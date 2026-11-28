/**
 * ASR setup diagnostic — PURE. Given what the thin runner read (settings file
 * text, env, backend install state, an audio duration), reports what the app
 * WOULD do: provider/api/endpoints/model/language with where each came from,
 * whether we host, warnings, and for an audio file how many uploads it takes
 * and a rough cost. No network: nothing is probed, only resolved.
 *
 * Severity (exit code of `check:asr` / `voicecast --check-asr`):
 * - 2 usage: bad flags, missing value, audio file that doesn't exist.
 * - 1 hard error — transcription would not work AS CONFIGURED:
 *     · the config is refused (the app refuses to transcribe);
 *     · settings.json isn't valid JSON — the app silently ignores the whole
 *       file and runs on defaults, i.e. your configuration is being dropped
 *       (the diagnostic is stricter than the app on purpose);
 *     · an audio file was given but couldn't be analyzed / planned.
 * - 0 ok, warnings printed: it runs, but something is worth knowing (no key,
 *   key over plain http, ignored fields, wrong-typed setting, backend not
 *   installed — a warning because, without probing, another service may
 *   already answer on the port).
 */
import path from "node:path";
import { parseWav, planChunks, DEFAULT_OVERLAP_S, type ChunkWindow } from "./asr-chunking";
import { resolveAsrProvider, type AsrProviderConfig, type AsrProviderSettings } from "./asr-provider";

type Env = Readonly<Record<string, string | undefined>>;

// ── arguments ──────────────────────────────────────────────────

export const CHECK_USAGE = `usage: check:asr [FILE] [--json] [--duration SECONDS] [--price-per-min USD] [--settings-dir DIR]
  FILE               audio/video to plan (wav read from its header; other formats via ffmpeg)
  --json             machine-readable report
  --duration S       skip probing: use this duration (seconds)
  --price-per-min P  your provider's price (USD per audio minute) for the cost estimate
  --settings-dir DIR where settings.json lives (default: the app's data dir)
exit: 0 ok (warnings allowed) · 1 refused config / invalid settings.json / audio not analyzable · 2 usage`;

export interface CheckArgs {
  file?: string;
  json: boolean;
  durationS?: number;
  pricePerMinUsd?: number;
  settingsDir?: string;
  help: boolean;
}

export function parseCheckArgs(argv: readonly string[]): CheckArgs | { usageError: string } {
  const out: CheckArgs = { json: false, help: false };
  const value = (i: number, flag: string): string | { usageError: string } =>
    argv[i + 1] === undefined || argv[i + 1]!.startsWith("--") ? { usageError: `${flag} needs a value` } : argv[i + 1]!;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") continue;
    if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--file" || a === "--duration" || a === "--price-per-min" || a === "--settings-dir") {
      const v = value(i, a);
      if (typeof v !== "string") return v;
      i++;
      if (a === "--file") out.file = v;
      else if (a === "--settings-dir") out.settingsDir = v;
      else {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || (a === "--duration" && n === 0)) {
          return { usageError: `${a} must be a ${a === "--duration" ? "positive" : "non-negative"} number, got "${v}"` };
        }
        if (a === "--duration") out.durationS = n;
        else out.pricePerMinUsd = n;
      }
    } else if (a.startsWith("-")) return { usageError: `unknown argument: ${a}` };
    else if (out.file === undefined) out.file = a;
    else return { usageError: `unexpected extra argument: ${a}` };
  }
  return out;
}

// ── where settings.json lives without electron ─────────────────

/** Mirrors the app's appDataDir() (electron userData/../voicecast). */
export function defaultAppDataDir(env: Env, platform: string, home: string): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const base =
    platform === "win32"
      ? (env.APPDATA ?? p.join(home, "AppData", "Roaming"))
      : platform === "darwin"
        ? p.join(home, "Library", "Application Support")
        : (env.XDG_CONFIG_HOME ?? p.join(home, ".config"));
  return p.join(base, "voicecast");
}

export type SettingsRead =
  | { status: "found"; settings: Record<string, unknown> }
  | { status: "missing" }
  | { status: "invalid"; problem: string };

/** Same acceptance rule as readSettings (an object), but says WHY it's rejected. */
export function interpretSettingsText(text: string | null): SettingsRead {
  if (text === null) return { status: "missing" };
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch (e) {
    // never echo the engine's message: V8 quotes a snippet of the file, which
    // can be the API key ("...rApiKey": sk-SECRET-..." is not valid JSON)
    const pos = /position (\d+)/.exec(e instanceof Error ? e.message : "");
    if (!pos) return { status: "invalid", problem: "not valid JSON" };
    const before = text.slice(0, Number(pos[1]));
    const line = before.split("\n").length;
    const col = before.length - before.lastIndexOf("\n");
    return { status: "invalid", problem: `not valid JSON (line ${line}, column ${col})` };
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { status: "invalid", problem: "not a JSON object" };
  return { status: "found", settings: j as Record<string, unknown> };
}

/** Known ASR keys with the wrong type are silently ignored by the resolver — say so. */
export function settingsTypeWarnings(s: Record<string, unknown>): string[] {
  const w: string[] = [];
  const want = (k: string, ok: boolean, type: string) => {
    if (!(k in s) || ok) return;
    // the key's value is never echoed, whatever its type
    const got = k === "asrApiKey" ? (Array.isArray(s[k]) ? "an array" : `a ${typeof s[k]}`) : JSON.stringify(s[k])?.slice(0, 40);
    w.push(`settings ${k} should be ${type} — ignored (got ${got})`);
  };
  want("asrHost", typeof s.asrHost === "boolean", "a boolean");
  for (const k of ["asrProvider", "asrApi", "asrModel", "asrApiKey", "asrLanguage"]) {
    want(k, typeof s[k] === "string", "a string");
  }
  want("asrUrls", Array.isArray(s.asrUrls) && s.asrUrls.every((u) => typeof u === "string"), "an array of strings");
  return w;
}

// ── audio: uploads and cost ────────────────────────────────────

/** The app always re-extracts audio to 16 kHz mono s16 wav (ffmpeg header incl. LIST chunk). */
export const EXTRACTED_WAV_HEADER_BYTES = 78;
export const EXTRACTED_BYTES_PER_S = 32_000;

/** OpenAI list prices, USD per audio minute (billed per second). Verify: prices change. */
export const OPENAI_PRICE_PER_MIN_USD: Record<string, number> = {
  "whisper-1": 0.006,
  "gpt-4o-transcribe": 0.006,
  "gpt-4o-mini-transcribe": 0.003,
};
export const OPENAI_PRICES_AS_OF = "2025-03";

/** Duration from the head of a file that is a wav (null = not a wav). */
export function wavDurationFromHead(head: Uint8Array, totalBytes: number): number | null {
  const info = parseWav(head, totalBytes);
  return info ? info.durationS : null;
}

/** "Duration: 00:47:12.34," from `ffmpeg -i` stderr → seconds. */
export function parseFfmpegDuration(stderr: string): number | null {
  const m = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(stderr);
  if (!m) return null;
  const s = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return s > 0 ? s : null;
}

export interface AudioPlan {
  durationS: number;
  uploadBytes: number;
  overlapS: number;
  chunks: (ChunkWindow & { bytes: number })[];
  billedSeconds: number;
  costUsd: number | null;
  costBasis: string;
}

export function planAudio(
  cfg: AsrProviderConfig,
  durationS: number,
  opts: { pricePerMinUsd?: number; overlapS?: number } = {},
): AudioPlan {
  const uploadBytes = EXTRACTED_WAV_HEADER_BYTES + Math.round(durationS * 16000) * 2;
  const overlapS = opts.overlapS ?? DEFAULT_OVERLAP_S;
  const windows = planChunks({ durationS, sizeBytes: uploadBytes, maxBytes: cfg.maxUploadBytes, overlapS });
  const chunks = windows.map((w) => ({
    ...w,
    bytes:
      windows.length === 1
        ? uploadBytes
        : 44 + (Math.ceil(w.endS * 16000) - Math.floor(w.startS * 16000)) * 2,
  }));
  // billed per request, rounded to the second (overlap is billed twice)
  const billedSeconds = windows.reduce((acc, w) => acc + Math.round(w.endS - w.startS), 0);

  let price: number | null = null;
  let costBasis: string;
  const host = (() => {
    try {
      return new URL(cfg.endpoints[0]?.baseUrl ?? "").hostname;
    } catch {
      return "";
    }
  })();
  if (opts.pricePerMinUsd !== undefined) {
    price = opts.pricePerMinUsd;
    costBasis = `your --price-per-min $${price}/min`;
  } else if (cfg.provider === "local") {
    price = 0;
    costBasis = "local model on this machine: no per-minute charge";
  } else if (cfg.api === "openai" && host === "api.openai.com" && cfg.model && cfg.model in OPENAI_PRICE_PER_MIN_USD) {
    price = OPENAI_PRICE_PER_MIN_USD[cfg.model]!;
    costBasis = `OpenAI ${cfg.model} list price $${price}/min as of ${OPENAI_PRICES_AS_OF} — verify, prices change`;
  } else {
    costBasis =
      cfg.api === "openai" && host === "api.openai.com"
        ? `no list price known for model "${cfg.model}" — pass --price-per-min`
        : `unknown for ${host || "this endpoint"} (not api.openai.com) — pass --price-per-min`;
  }
  const costUsd = price === null ? null : Math.round((billedSeconds / 60) * price * 10_000) / 10_000;
  return { durationS, uploadBytes, overlapS, chunks, billedSeconds, costUsd, costBasis };
}

// ── the report ─────────────────────────────────────────────────

export interface AsrCheckInput {
  env: Env;
  settingsPath: string;
  settingsRead: SettingsRead;
  /** null = not checked (provider isn't local). */
  backend: { dir: string; installed: boolean } | null;
  audio?: { path: string; durationS: number | null; error?: string };
  pricePerMinUsd?: number;
}

export interface AsrCheckReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  settings: { path: string; status: SettingsRead["status"] };
  provider: AsrProviderConfig["provider"];
  providerSource: AsrProviderConfig["providerSource"];
  api: AsrProviderConfig["api"];
  apiSource: AsrProviderConfig["apiSource"];
  endpoints: { name: string; url: string; transcribe: string; health: string }[];
  model: string | null;
  modelSource: AsrProviderConfig["modelSource"];
  language: string | null;
  languageSource: AsrProviderConfig["languageSource"];
  hasKey: boolean;
  maxUploadBytes: number | null;
  hosting: { local: boolean; summary: string; backend: { dir: string; installed: boolean } | null };
  audio?: { path: string; error?: string } & Partial<AudioPlan>;
}

export function buildAsrCheckReport(input: AsrCheckInput): AsrCheckReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  let settings: AsrProviderSettings = {};
  if (input.settingsRead.status === "found") {
    settings = input.settingsRead.settings as AsrProviderSettings;
    warnings.push(...settingsTypeWarnings(input.settingsRead.settings));
  } else if (input.settingsRead.status === "invalid") {
    errors.push(
      `settings.json at ${input.settingsPath} is ${input.settingsRead.problem} — the app ignores the WHOLE file and runs on defaults`,
    );
  }
  const cfg = resolveAsrProvider(settings, input.env);
  if (cfg.error) errors.push(`config refused: ${cfg.error}`);
  warnings.push(...cfg.warnings);

  let summary: string;
  if (cfg.error) summary = "no — config refused";
  else if (cfg.provider !== "local") summary = "no — external provider: nothing is spawned";
  else if (cfg.hostLocal) summary = `yes — spawns the local service on :${cfg.port} (model ${cfg.model})`;
  else if (cfg.hostSwitch.source === "env") {
    summary = "no — VOICECAST_ASR_HOST=0";
    warnings.push(
      `VOICECAST_ASR_HOST=0 with the local provider: nothing is hosted — transcription only works if another service already answers on :${cfg.port}`,
    );
  } else summary = "no — switched off in settings (asrHost:false); an explicit transcription (F9) switches it back on";

  if (cfg.hostLocal && input.backend && !input.backend.installed) {
    warnings.push(
      `local backend not installed at ${input.backend.dir} — hosting will fail (run scripts/setup-asr-backend.sh / .ps1); ` +
        `transcription then only works if another service already answers on :${cfg.port}`,
    );
  }

  let audio: AsrCheckReport["audio"];
  if (input.audio) {
    const a = input.audio;
    if (a.durationS === null) {
      audio = { path: a.path, error: a.error ?? "couldn't determine the duration" };
      errors.push(`audio ${a.path}: ${audio.error}`);
    } else if (cfg.error) {
      audio = { path: a.path, durationS: a.durationS, error: "not planned: the config is refused" };
    } else {
      try {
        audio = { path: a.path, ...planAudio(cfg, a.durationS, { pricePerMinUsd: input.pricePerMinUsd }) };
      } catch (e) {
        audio = { path: a.path, durationS: a.durationS, error: e instanceof Error ? e.message : String(e) };
        errors.push(`audio ${a.path}: ${audio.error}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    settings: { path: input.settingsPath, status: input.settingsRead.status },
    provider: cfg.provider,
    providerSource: cfg.providerSource,
    api: cfg.api,
    apiSource: cfg.apiSource,
    endpoints: cfg.endpoints.map((e) => ({ name: e.name, url: e.baseUrl, transcribe: e.transcribe, health: e.health })),
    model: cfg.model,
    modelSource: cfg.modelSource,
    language: cfg.language,
    languageSource: cfg.languageSource,
    hasKey: Boolean(cfg.apiKey),
    maxUploadBytes: cfg.maxUploadBytes,
    hosting: { local: cfg.hostLocal, summary, backend: input.backend },
    audio,
  };
}

export function exitCodeForCheck(r: AsrCheckReport): 0 | 1 {
  return r.ok ? 0 : 1;
}

// ── text rendering ─────────────────────────────────────────────

const mb = (n: number) => `${(n / 1_000_000).toFixed(1)} MB`;
function hms(s: number): string {
  const t = Math.round(s);
  return `${Math.floor(t / 3600)}:${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

export function formatAsrCheckReport(r: AsrCheckReport): string {
  const L: string[] = [];
  const row = (k: string, v: string) => L.push(`  ${k.padEnd(11)}${v}`);
  L.push("voicecast ASR check");
  row("settings", `${r.settings.path} (${r.settings.status})`);
  row("provider", `${r.provider ?? "?"} (${r.providerSource})`);
  row("api", `${r.api ?? "?"} (${r.apiSource})`);
  if (r.endpoints.length === 0) row("endpoints", "none");
  r.endpoints.forEach((e, i) => {
    row(i === 0 ? "endpoints" : "", `${i + 1}. ${e.name}${e.name !== e.url ? `  ${e.url}` : ""}`);
    row("", `   transcribe ${e.transcribe}`);
    row("", `   health     ${e.health}`);
  });
  row("model", r.model ? `${r.model} (${r.modelSource})` : `server default (${r.modelSource})`);
  row(
    "language",
    r.language
      ? `${r.language} (${r.languageSource})`
      : "not set → each backend's default (local: pt + Portuguese prompt; openai: auto-detect)",
  );
  if (r.provider === "external") row("key", r.hasKey ? "yes" : "no");
  row("upload cap", r.maxUploadBytes ? `${mb(r.maxUploadBytes)} per request — longer audio is chunked` : "none (whole file per request)");
  row("hosting", r.hosting.summary);
  if (r.hosting.backend) row("backend", `${r.hosting.backend.dir} (${r.hosting.backend.installed ? "installed" : "NOT installed"})`);

  if (r.audio) {
    const a = r.audio;
    L.push("", `audio ${a.path}`);
    if (a.durationS !== undefined) {
      row("duration", `${hms(a.durationS)} (${a.durationS.toFixed(1)} s)${a.uploadBytes ? ` → 16 kHz mono wav ≈ ${mb(a.uploadBytes)}` : ""}`);
    }
    if (a.chunks) {
      if (a.chunks.length === 1) row("uploads", `1 (fits${r.maxUploadBytes ? ` the ${mb(r.maxUploadBytes)} cap` : ": no cap"}) — not chunked`);
      else {
        const len = a.chunks[0]!.endS - a.chunks[0]!.startS;
        row("uploads", `${a.chunks.length} chunks of ~${(len / 60).toFixed(1)} min, ${a.overlapS} s overlap`);
        for (const c of a.chunks) row("", `${c.index + 1}. ${hms(c.startS)}–${hms(c.endS)}  ${mb(c.bytes)}`);
      }
      row(
        "cost",
        a.costUsd === null || a.costUsd === undefined
          ? `unknown — ${a.costBasis}`
          : `≈ $${a.costUsd === 0 ? "0" : a.costUsd.toFixed(a.costUsd >= 0.01 ? 2 : 4)} for ${a.billedSeconds} s billed${a.chunks.length > 1 ? " (overlap billed twice)" : ""} · ${a.costBasis}; retries re-bill`,
      );
    }
    if (a.error) row("error", a.error);
  }

  L.push("");
  if (r.warnings.length) {
    L.push(`warnings (${r.warnings.length})`);
    for (const w of r.warnings) L.push(`  - ${w}`);
  }
  if (r.errors.length) {
    L.push(`ERRORS (${r.errors.length})`);
    for (const e of r.errors) L.push(`  - ${e}`);
  }
  L.push(r.ok ? `result: OK${r.warnings.length ? ` with ${r.warnings.length} warning(s)` : ""}` : "result: FAILED");
  return L.join("\n");
}
