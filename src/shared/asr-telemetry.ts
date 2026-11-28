/**
 * ASR telemetry — PURE recording. The pipeline (asr-adapters / asr-chunking)
 * reports what happened through `AsrDeps.observe`; a recorder folds those
 * observations into ONE summary per transcription; this module maps the
 * summary to metrics (on the lazy telemetry core — fake meter in tests) and to
 * span attributes. src/main/asr.ts only wraps the call in a span and emits.
 *
 * LABEL POLICY (metrics) — only closed sets, enforced by `closed()`:
 *   provider  local | external | unknown
 *   api       voicecast | openai | unknown
 *   outcome   ok | failed | refused
 *   error_kind none | refused | auth | rate_limited | too_large | client_error
 *             | server_error | timeout | network | bad_response
 *             | not_splittable | other
 *   chunked   true | false
 *   reason    (retries) rate_limited | server_error | timeout | network | other
 * Anything outside a set becomes "unknown"/"other", so cardinality is bounded
 * by construction (worst case a few hundred series, realistically < 20).
 * NEVER a label: URL, endpoint name (its default is the URL), key, model
 * (free text, may be a local path), language, file names, error messages.
 *
 * SPAN (`asr.transcribe`) — richer, per-trace detail, still no secrets:
 * model (local paths masked), language, endpoint POSITION in the failover list
 * and its HOST (never path/query), counts, bytes, seconds, has_key (boolean —
 * the key itself never leaves asr-provider).
 */
import type { Attributes, VCCounter, VCHistogram } from "./telemetry-core";
import type { AsrProviderConfig } from "./asr-provider";

export type AsrErrorKind =
  | "refused"
  | "auth"
  | "rate_limited"
  | "too_large"
  | "client_error"
  | "server_error"
  | "timeout"
  | "network"
  | "bad_response"
  | "not_splittable"
  | "other";

/** What the pure pipeline reports (AsrDeps.observe). */
export type AsrObservation =
  | { type: "audio"; bytes: number; seconds: number | null }
  | { type: "chunks"; count: number }
  | { type: "attempt"; endpointIndex: number; bytes: number; ok: boolean; status?: number; errorKind?: AsrErrorKind }
  | { type: "retry"; endpointIndex: number; reason: AsrErrorKind; delayMs: number }
  | { type: "failover"; fromEndpointIndex: number }
  | { type: "split_failed" }
  /** a request gave up for good; the FIRST one is the transcription's cause
   *  (parallel siblings aborted after it never report) */
  | { type: "failed"; errorKind: AsrErrorKind }
  /** parallel chunk scheduling stats (asr-scheduler.ts) */
  | { type: "schedule"; cap: number; peakInFlight: number; holds: number };

export function errorKindForStatus(status: number): AsrErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 408) return "timeout";
  if (status === 413) return "too_large";
  if (status === 429) return "rate_limited";
  if (status >= 400 && status < 500) return "client_error";
  if (status >= 500 && status < 600) return "server_error";
  return "other";
}

/** fetch() exceptions: our deadline → timeout; undici errors carry an errno-ish code on `cause`. */
export function errorKindForException(e: unknown): AsrErrorKind {
  if (!e || typeof e !== "object") return "other";
  const err = e as { name?: unknown; message?: unknown; cause?: unknown };
  if (err.name === "TimeoutError" || err.name === "AbortError") return "timeout";
  const causeCode = (err.cause as { code?: unknown } | undefined)?.code;
  if (typeof causeCode === "string" || err.message === "fetch failed") return "network";
  return "other";
}

// ── recorder ───────────────────────────────────────────────────

export interface AsrTranscriptionSummary {
  provider: AsrProviderConfig["provider"];
  api: AsrProviderConfig["api"];
  outcome: "ok" | "failed" | "refused";
  errorKind: AsrErrorKind | null;
  chunks: number;
  attempts: number;
  retries: number;
  retryReasons: Partial<Record<AsrErrorKind, number>>;
  failovers: number;
  uploadedBytes: number;
  audioBytes: number | null;
  audioSeconds: number | null;
  elapsedS: number;
  /** Parallel chunks: cap, peak in flight, 429 holds (null when not chunked). */
  parallel: { cap: number; peakInFlight: number; holds: number } | null;
  /** 1-based position of the last endpoint tried (0 = none). */
  endpointIndex: number;
  endpointHost: string | null;
  endpointCount: number;
  model: string | null;
  language: string | null;
  hasKey: boolean;
}

export function createAsrRecorder(cfg: AsrProviderConfig) {
  let audioBytes: number | null = null;
  let audioSeconds: number | null = null;
  let chunks = 0;
  let attempts = 0;
  let uploadedBytes = 0;
  let failovers = 0;
  let splitFailed = false;
  let lastIndex = -1;
  let lastFailure: AsrErrorKind | null = null;
  let fatal: AsrErrorKind | null = null;
  let parallel: AsrTranscriptionSummary["parallel"] = null;
  const retryReasons: Partial<Record<AsrErrorKind, number>> = {};

  const observe = (o: AsrObservation): void => {
    switch (o.type) {
      case "audio":
        audioBytes = o.bytes;
        audioSeconds = o.seconds;
        return;
      case "chunks":
        chunks = o.count;
        return;
      case "attempt":
        attempts++;
        uploadedBytes += o.bytes;
        lastIndex = o.endpointIndex;
        if (!o.ok) lastFailure = o.errorKind ?? (o.status !== undefined ? errorKindForStatus(o.status) : "other");
        return;
      case "retry":
        retryReasons[o.reason] = (retryReasons[o.reason] ?? 0) + 1;
        return;
      case "failover":
        failovers++;
        return;
      case "split_failed":
        splitFailed = true;
        return;
      case "failed":
        fatal ??= o.errorKind;
        return;
      case "schedule":
        parallel = { cap: o.cap, peakInFlight: o.peakInFlight, holds: o.holds };
        return;
    }
  };

  const finish = (result: { ok: boolean }, elapsedMs: number): AsrTranscriptionSummary => {
    const outcome = cfg.error ? "refused" : result.ok ? "ok" : "failed";
    const errorKind: AsrErrorKind | null =
      outcome === "ok"
        ? null
        : outcome === "refused"
          ? "refused"
          : splitFailed
            ? "not_splittable"
            : (fatal ?? lastFailure ?? "other");
    const ep = lastIndex >= 0 ? cfg.endpoints[lastIndex] : undefined;
    let endpointHost: string | null = null;
    try {
      endpointHost = ep ? new URL(ep.baseUrl).host : null; // host[:port] only — never path/query
    } catch {}
    return {
      provider: cfg.provider,
      api: cfg.api,
      outcome,
      errorKind,
      chunks: outcome === "refused" ? 0 : Math.max(chunks, attempts > 0 ? 1 : 0),
      attempts,
      retries: Object.values(retryReasons).reduce((a, b) => a + (b ?? 0), 0),
      retryReasons,
      failovers,
      parallel,
      uploadedBytes,
      audioBytes,
      audioSeconds,
      elapsedS: Math.max(0, elapsedMs) / 1000,
      endpointIndex: lastIndex + 1,
      endpointHost,
      endpointCount: cfg.endpoints.length,
      model: cfg.model,
      language: cfg.language,
      hasKey: Boolean(cfg.apiKey),
    };
  };

  return { observe, finish };
}

// ── metrics (labels: closed sets only) ─────────────────────────

export const ASR_METRICS = {
  transcriptions: ["voicecast_asr_transcriptions_total", "ASR transcriptions by provider/api/outcome/error_kind/chunked"],
  seconds: ["voicecast_asr_transcription_seconds", "ASR transcription wall time (all chunks, retries and waits)"],
  audioSeconds: ["voicecast_asr_audio_seconds", "duration of the audio sent to the ASR"],
  chunks: ["voicecast_asr_chunks_total", "upload chunks (1 per unchunked transcription)"],
  uploadedBytes: ["voicecast_asr_uploaded_bytes_total", "audio bytes uploaded to the ASR, retries included"],
  retries: ["voicecast_asr_retries_total", "same-endpoint retries by reason"],
  failovers: ["voicecast_asr_failovers_total", "endpoint failovers (gave up on one, tried the next)"],
} as const;

const PROVIDERS = ["local", "external"] as const;
const APIS = ["voicecast", "openai"] as const;
const OUTCOMES = ["ok", "failed", "refused"] as const;
const ERROR_KINDS = [
  "refused", "auth", "rate_limited", "too_large", "client_error", "server_error",
  "timeout", "network", "bad_response", "not_splittable", "other",
] as const;
const RETRY_REASONS = ["rate_limited", "server_error", "timeout", "network"] as const;

/** The only way a label value is produced: a member of `allowed`, else `fallback`. */
export function closed(value: unknown, allowed: readonly string[], fallback: string): string {
  return typeof value === "string" && allowed.includes(value) ? value : fallback;
}

export function asrBaseLabels(s: Pick<AsrTranscriptionSummary, "provider" | "api">): Attributes {
  return { provider: closed(s.provider, PROVIDERS, "unknown"), api: closed(s.api, APIS, "unknown") };
}

export interface AsrMetricSink {
  counter(name: string, description: string): VCCounter;
  histogram(name: string, description: string): VCHistogram;
}

/** Emits one transcription's metrics. */
export function recordAsrTranscription(tel: AsrMetricSink, s: AsrTranscriptionSummary): void {
  const base = asrBaseLabels(s);
  const outcome = closed(s.outcome, OUTCOMES, "failed");
  const c = (k: keyof typeof ASR_METRICS) => tel.counter(ASR_METRICS[k][0], ASR_METRICS[k][1]);
  const h = (k: keyof typeof ASR_METRICS) => tel.histogram(ASR_METRICS[k][0], ASR_METRICS[k][1]);

  c("transcriptions").add(1, {
    ...base,
    outcome,
    error_kind: s.errorKind === null ? "none" : closed(s.errorKind, ERROR_KINDS, "other"),
    chunked: s.chunks > 1,
  });
  h("seconds").record(s.elapsedS, { ...base, outcome });
  if (s.outcome === "refused") return; // nothing was sent
  if (s.audioSeconds !== null) h("audioSeconds").record(s.audioSeconds, base);
  if (s.chunks > 0) c("chunks").add(s.chunks, base);
  if (s.uploadedBytes > 0) c("uploadedBytes").add(s.uploadedBytes, base);
  for (const [reason, n] of Object.entries(s.retryReasons)) {
    if (n) c("retries").add(n, { ...base, reason: closed(reason, RETRY_REASONS, "other") });
  }
  if (s.failovers > 0) c("failovers").add(s.failovers, base);
}

// ── span attributes ────────────────────────────────────────────

/** Free-text model ids stay (HF ids like "Systran/faster-whisper-large-v3"); local paths are masked. */
export function spanSafeModel(model: string | null): string {
  if (!model) return "server-default";
  if (/^(\/|~|\.{1,2}[\\/]|[A-Za-z]:[\\/]|\\\\)/.test(model)) return "local-path";
  return model.slice(0, 80);
}

export function asrSpanStartAttributes(cfg: AsrProviderConfig, audioBytes: number): Attributes {
  return {
    "asr.provider": closed(cfg.provider, PROVIDERS, "unknown"),
    "asr.api": closed(cfg.api, APIS, "unknown"),
    "asr.model": spanSafeModel(cfg.model),
    "asr.language": cfg.language ?? "backend-default",
    "asr.endpoints": cfg.endpoints.length,
    "asr.has_key": Boolean(cfg.apiKey),
    "asr.audio_bytes": audioBytes,
  };
}

export function asrSpanEndAttributes(s: AsrTranscriptionSummary): Attributes {
  const a: Attributes = {
    "asr.outcome": s.outcome,
    "asr.error_kind": s.errorKind ?? "none",
    "asr.chunks": s.chunks,
    "asr.attempts": s.attempts,
    "asr.retries": s.retries,
    "asr.failovers": s.failovers,
    "asr.uploaded_bytes": s.uploadedBytes,
    "asr.endpoint.index": s.endpointIndex,
  };
  if (s.endpointHost) a["asr.endpoint.host"] = s.endpointHost;
  if (s.parallel) {
    a["asr.parallel.cap"] = s.parallel.cap;
    a["asr.parallel.peak"] = s.parallel.peakInFlight;
    a["asr.parallel.holds"] = s.parallel.holds;
  }
  if (s.audioSeconds !== null) a["asr.audio_seconds"] = Math.round(s.audioSeconds * 100) / 100;
  return a;
}
