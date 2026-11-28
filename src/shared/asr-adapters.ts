/**
 * ASR adapters — PURE request building + response mapping per HTTP shape, and
 * the failover loop with an INJECTED fetch (no electron, no fs, no network of
 * its own). src/main/asr.ts passes the real fetch; tests pass a mock.
 *
 * Which adapter runs is decided by src/shared/asr-provider.ts (`cfg.api`).
 *
 * - voicecast: POST <base>/v1/transcribe[?model=] — multipart `file`;
 *   response {text, language, words[{w,start,end,p}], segments, model}.
 * - openai:    POST <root>/v1/audio/transcriptions — multipart `file`, `model`,
 *   `response_format=verbose_json`, `timestamp_granularities[]=word|segment`,
 *   `language` only when the asrLanguage setting is set (and not "auto");
 *   response {text, language (NAME, e.g. "portuguese"), duration,
 *   segments[{start,end,text,avg_logprob,…}], words?[{word,start,end}]}.
 *
 * OpenAI → Transcript mapping rules:
 * - language names are normalized to the ISO 639-1 code our service returns
 *   ("portuguese" → "pt"); codes pass through; unknown names are kept as-is.
 * - words/segment texts are trimmed, times rounded to 0.01s, like our service.
 * - words: ONLY real word timings. If the server returns none (model without
 *   word granularity), `words` stays EMPTY — we never synthesize timings;
 *   consumers fall back to segments (see speechInRange in segments.ts).
 * - p: OpenAI has no per-word probability. Each word gets its segment's
 *   confidence exp(avg_logprob) and the transcript says so with
 *   `wordConfidence: "segment"`; with no avg_logprob at all p = 1 and
 *   `wordConfidence: "none"` (p carries no signal).
 */
import { normalizeLanguage } from "./asr-languages";
import { asrRequestHeaders, type AsrApiId, type AsrEndpoint, type AsrProviderConfig } from "./asr-provider";
import { ASR_MAX_ATTEMPTS, decideRetry, type RetryDecision } from "./asr-retry";
import {
  errorKindForException,
  errorKindForStatus,
  type AsrErrorKind,
  type AsrObservation,
} from "./asr-telemetry";

export { normalizeLanguage } from "./asr-languages";

export interface AsrWord {
  w: string;
  start: number;
  end: number;
  p: number;
}
export interface AsrSegment {
  start: number;
  end: number;
  text: string;
  avg_logprob?: number;
}
export interface Transcript {
  text: string;
  language: string | null;
  words: AsrWord[];
  segments: AsrSegment[];
  model?: string;
  transcribedAt: string;
  /** What `words[].p` means: "word" = real per-word probability (our service;
   *  also what an absent field means in older transcripts), "segment" = the
   *  containing segment's exp(avg_logprob), "none" = no signal (p = 1). */
  wordConfidence?: "word" | "segment" | "none";
}

export interface AsrAudio {
  bytes: Uint8Array;
  filename: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface AsrDeps {
  fetch: FetchLike;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Waits between retry attempts (tests inject an instant fake). */
  sleep?: (ms: number) => Promise<void>;
  /** Telemetry hook: what happened (attempts, retries, failovers, chunks). Never throws into the pipeline. */
  observe?: (o: AsrObservation) => void;
  /** Parallel chunks: aborted when a sibling chunk failed (asr-scheduler.ts). */
  signal?: AbortSignal;
  /** Parallel chunks: a request slot for EVERY attempt (shared limit + "slow down"
   *  gate, asr-scheduler.ts); call the returned release once the response is in. */
  acquire?: () => Promise<() => void>;
}

/** Thrown when `deps.signal` aborted the work (a sibling chunk already failed). */
export class AsrAbortedError extends Error {
  constructor() {
    super("aborted: another chunk of this transcription failed");
    this.name = "AsrAbortedError";
  }
}

/** Calls deps.observe, swallowing observer bugs — telemetry must never break a transcription. */
export function observeSafe(deps: AsrDeps, o: AsrObservation): void {
  try {
    deps.observe?.(o);
  } catch {}
}

const realSleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

export interface BuiltRequest {
  url: string;
  init: { method: "POST"; headers: Record<string, string>; body: FormData };
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

// ── request building ───────────────────────────────────────────

const MIME_BY_EXT: Record<string, string> = {
  wav: "audio/wav",
  webm: "audio/webm",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
};

export function mimeFromFilename(filename: string): string {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/** Builds the transcription request for one endpoint (no I/O). */
export function buildTranscribeRequest(
  cfg: Pick<AsrProviderConfig, "api" | "provider" | "apiKey" | "model" | "language">,
  ep: AsrEndpoint,
  audio: AsrAudio,
): BuiltRequest {
  const headers = asrRequestHeaders(cfg);
  const form = new FormData();
  if (cfg.api === "openai") {
    // model is mandatory in the OpenAI form (the resolver defaults it to whisper-1)
    form.append("file", new Blob([new Uint8Array(audio.bytes)], { type: mimeFromFilename(audio.filename) }), audio.filename);
    form.append("model", cfg.model ?? "whisper-1");
    form.append("response_format", "verbose_json");
    // only when set; "auto" = omit = OpenAI's own auto-detection
    if (cfg.language && cfg.language !== "auto") form.append("language", cfg.language);
    // ask for BOTH: word alone may drop segments on some servers
    form.append("timestamp_granularities[]", "word");
    form.append("timestamp_granularities[]", "segment");
  } else {
    // unchanged from the pre-adapter client (model/language travel in the URL query)
    form.append("file", new Blob([new Uint8Array(audio.bytes)], { type: "audio/webm" }), audio.filename);
  }
  return { url: ep.transcribe, init: { method: "POST", headers, body: form } };
}

// ── response mapping ───────────────────────────────────────────

/** Our own contract — same lenient mapping the client always had. */
export function mapVoicecastResponse(j: unknown, now: Date): Transcript {
  const o = (j && typeof j === "object" ? j : {}) as {
    text?: string;
    language?: string | null;
    words?: AsrWord[];
    segments?: AsrSegment[];
    model?: string;
  };
  return {
    text: o.text ?? "",
    language: o.language ?? null,
    words: o.words ?? [],
    segments: o.segments ?? [],
    model: o.model,
    transcribedAt: now.toISOString(),
    wordConfidence: "word",
  };
}

/** Confidence of the segment closest to t (0 distance when inside it). */
function segmentConfidence(
  segs: { start: number; end: number; conf?: number }[],
  t: number,
): number | undefined {
  let best: number | undefined;
  let bestD = Infinity;
  for (const s of segs) {
    if (s.conf === undefined) continue;
    const d = t < s.start ? s.start - t : t > s.end ? t - s.end : 0;
    if (d < bestD) {
      bestD = d;
      best = s.conf;
    }
  }
  return best;
}

/** OpenAI verbose_json → Transcript. Throws when the body isn't verbose_json-like. */
export function mapOpenAiVerboseJson(j: unknown, ctx: { model: string | null; now: Date }): Transcript {
  if (!j || typeof j !== "object" || typeof (j as { text?: unknown }).text !== "string") {
    throw new Error(
      "unexpected OpenAI response (no text) — does the server/model support response_format=verbose_json?",
    );
  }
  const o = j as { text: string; language?: unknown; segments?: unknown; words?: unknown; model?: unknown };

  const rawSegs = Array.isArray(o.segments) ? o.segments : [];
  const segs: { seg: AsrSegment; conf?: number }[] = [];
  for (const raw of rawSegs) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as { start?: unknown; end?: unknown; text?: unknown; avg_logprob?: unknown };
    const start = num(r.start);
    const end = num(r.end);
    if (start === undefined || end === undefined) continue;
    const lp = num(r.avg_logprob);
    const seg: AsrSegment = { start: r2(start), end: r2(end), text: typeof r.text === "string" ? r.text.trim() : "" };
    if (lp !== undefined) seg.avg_logprob = r3(lp);
    segs.push({ seg, conf: lp === undefined ? undefined : Math.min(1, Math.max(0, Math.exp(lp))) });
  }
  const confSegs = segs.map((s) => ({ start: s.seg.start, end: s.seg.end, conf: s.conf }));
  const hasConf = segs.some((s) => s.conf !== undefined);

  const words: AsrWord[] = [];
  for (const raw of Array.isArray(o.words) ? o.words : []) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as { word?: unknown; start?: unknown; end?: unknown };
    const w = typeof r.word === "string" ? r.word.trim() : "";
    const start = num(r.start);
    const end = num(r.end);
    if (!w || start === undefined || end === undefined) continue;
    const conf = segmentConfidence(confSegs, (start + end) / 2);
    words.push({ w, start: r2(start), end: r2(end), p: conf === undefined ? 1 : r3(conf) });
  }

  return {
    text: o.text.trim(),
    language: normalizeLanguage(o.language),
    words,
    segments: segs.map((s) => s.seg),
    model: typeof o.model === "string" && o.model ? o.model : (ctx.model ?? undefined),
    transcribedAt: ctx.now.toISOString(),
    wordConfidence: hasConf ? "segment" : "none",
  };
}

export function parseTranscribeResponse(
  api: AsrApiId | null,
  j: unknown,
  ctx: { model: string | null; now: Date },
): Transcript {
  return api === "openai" ? mapOpenAiVerboseJson(j, ctx) : mapVoicecastResponse(j, ctx.now);
}

// ── errors ─────────────────────────────────────────────────────

/** Human error for a non-2xx answer. Server detail is included (truncated)
 *  with the key scrubbed in case the server echoes it. */
export function describeHttpError(
  cfg: Pick<AsrProviderConfig, "provider" | "apiKey">,
  epName: string,
  status: number,
  body: string,
): string {
  let msg = `HTTP ${status} from ${epName}`;
  if (cfg.provider === "external" && (status === 401 || status === 403)) {
    msg += ` — ${cfg.apiKey ? "key rejected" : "endpoint requires a key"} (VOICECAST_ASR_KEY / settings asrApiKey)`;
  } else if (status === 413) {
    msg += " — audio too large for this endpoint (long audio is chunked to fit OpenAI's 25 MB cap; this server's cap is lower)";
  }
  let detail = "";
  try {
    const j = JSON.parse(body) as { error?: { message?: unknown } | string; detail?: unknown };
    const m = typeof j.error === "object" ? j.error?.message : j.error ?? j.detail;
    detail = typeof m === "string" ? m : m !== undefined ? JSON.stringify(m) : "";
  } catch {
    detail = body;
  }
  detail = detail.replace(/\s+/g, " ").trim();
  if (cfg.apiKey) detail = detail.split(cfg.apiKey).join("***");
  if (detail) msg += `: ${detail.length > 200 ? `${detail.slice(0, 200)}…` : detail}`;
  return msg;
}

// ── operations (failover over cfg.endpoints, injected fetch) ───

/**
 * Transcribes via the first endpoint that answers; throws with the last error.
 * Transient failures (asr-retry.ts: 429/5xx/resets, external only) retry the
 * SAME endpoint with backoff / Retry-After before failing over to the next.
 */
export async function transcribeWith(
  cfg: AsrProviderConfig,
  audio: AsrAudio,
  deps: AsrDeps,
  timeoutMs = 600_000,
): Promise<Transcript> {
  if (cfg.error) throw new Error(`ASR refused: ${cfg.error}`);
  const sleep = deps.sleep ?? realSleep;
  const nowMs = () => (deps.now?.() ?? new Date()).getTime();
  let lastErr = "no endpoint";
  let lastKind: AsrErrorKind = "other";
  const aborted = () => deps.signal?.aborted === true;
  for (const [epIndex, ep] of cfg.endpoints.entries()) {
    if (epIndex > 0) observeSafe(deps, { type: "failover", fromEndpointIndex: epIndex - 1 });
    deps.log?.(
      `ASR: transcribing via ${ep.name} [${cfg.provider}/${cfg.api}, model ${cfg.model ?? "server default"}] ` +
        `(${(audio.bytes.length / 1_048_576).toFixed(2)}MB)`,
    );
    for (let attempt = 1; ; attempt++) {
      if (aborted()) throw new AsrAbortedError();
      const release = (await deps.acquire?.()) ?? (() => {});
      if (aborted()) {
        release();
        throw new AsrAbortedError();
      }
      const req = buildTranscribeRequest(cfg, ep, audio); // fresh body per attempt
      let decision: RetryDecision;
      const bytes = audio.bytes.length;
      let failKind: AsrErrorKind = "other";
      try {
        const deadline = AbortSignal.timeout(timeoutMs);
        const signal = deps.signal ? AbortSignal.any([deps.signal, deadline]) : deadline;
        const r = await deps.fetch(req.url, { ...req.init, signal });
        if (r.ok) {
          failKind = "bad_response"; // from here on, a throw is the body, not the transport
          const t = parseTranscribeResponse(cfg.api, await r.json(), {
            model: cfg.model,
            now: deps.now?.() ?? new Date(),
          });
          observeSafe(deps, { type: "attempt", endpointIndex: epIndex, bytes, ok: true, status: r.status });
          return t;
        }
        const body = await r.text().catch(() => "");
        lastErr = describeHttpError(cfg, ep.name, r.status, body);
        lastKind = errorKindForStatus(r.status);
        observeSafe(deps, { type: "attempt", endpointIndex: epIndex, bytes, ok: false, status: r.status, errorKind: lastKind });
        decision = decideRetry({ provider: cfg.provider, attempt, status: r.status, body, headers: r.headers, nowMs: nowMs() });
      } catch (e) {
        // our own abort (a sibling failed) is not this endpoint's failure: no telemetry, no retry
        if (aborted()) throw new AsrAbortedError();
        lastErr = `${ep.name}: ${e instanceof Error ? e.message : String(e)}`;
        lastKind = failKind === "bad_response" ? "bad_response" : errorKindForException(e);
        observeSafe(deps, { type: "attempt", endpointIndex: epIndex, bytes, ok: false, errorKind: lastKind });
        decision = decideRetry({ provider: cfg.provider, attempt, error: e, nowMs: nowMs() });
      } finally {
        release(); // the response is in (or failed): free the slot before any backoff sleep
      }
      if (!decision.retry) {
        if (attempt > 1) lastErr += ` (after ${attempt} attempts)`;
        if (decision.detail) lastErr += ` (${decision.detail})`;
        break;
      }
      observeSafe(deps, {
        type: "retry",
        endpointIndex: epIndex,
        reason: decision.kind,
        delayMs: decision.delayMs,
      });
      deps.log?.(
        `ASR: ${decision.reason} from ${ep.name} — retrying in ${(decision.delayMs / 1000).toFixed(1)}s ` +
          `(attempt ${attempt + 1}/${ASR_MAX_ATTEMPTS})`,
      );
      await sleep(decision.delayMs);
    }
  }
  observeSafe(deps, { type: "failed", errorKind: lastKind });
  throw new Error(`ASR unavailable (${lastErr})`);
}

/** One health pass over the endpoints (voicecast: /health; openai: GET /v1/models). */
export async function probeHealthOnce(
  cfg: AsrProviderConfig,
  deps: Pick<AsrDeps, "fetch">,
): Promise<{ ok: boolean; source?: string }> {
  const headers = asrRequestHeaders(cfg);
  for (const ep of cfg.endpoints) {
    try {
      const r = await deps.fetch(ep.health, { headers, signal: AbortSignal.timeout(3000) });
      if (r.ok) return { ok: true, source: ep.name };
    } catch {}
  }
  return { ok: false };
}

/** Model load state (voicecast only; openai has no such concept → null). */
export async function fetchModelStatus(
  cfg: AsrProviderConfig,
  deps: Pick<AsrDeps, "fetch">,
): Promise<{ loaded: boolean; expectedLoadS: number } | null> {
  const headers = asrRequestHeaders(cfg);
  for (const ep of cfg.endpoints) {
    if (!ep.modelStatus) continue;
    try {
      const r = await deps.fetch(ep.modelStatus, { headers, signal: AbortSignal.timeout(2500) });
      if (!r.ok) continue;
      const j = (await r.json()) as { loaded?: boolean; expected_load_s?: number };
      return { loaded: Boolean(j.loaded), expectedLoadS: Number(j.expected_load_s) || 0 };
    } catch {}
  }
  return null;
}
