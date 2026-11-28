/**
 * ASR provider resolution — PURE (no electron, no fs, no network). Given the
 * persisted settings and the environment, decides WHICH ASR we talk to, the
 * exact endpoint URLs, the model, and whether we host our own backend. The
 * side with effects lives in src/main/asr.ts (client) and src/main/asr-host.ts
 * (supervisor); both read from here so they can never disagree (before this
 * module the client hardcoded :8701 while the host honored VOICECAST_ASR_PORT).
 *
 * Providers:
 * - `local`    — our vendored faster-whisper service on 127.0.0.1:<port>,
 *                spawned/supervised by asr-host.ts (subject to the host switch).
 * - `external` — one or more remote endpoints, failover in list order, optional
 *                bearer key. We never host. Their HTTP shape is the `api`:
 *
 * APIs (adapter choice — orthogonal to the provider; request building and
 * response mapping live in src/shared/asr-adapters.ts):
 * - `voicecast` (default) — our own contract: /health, /v1/transcribe?model=,
 *                /v1/model-status. The only shape the local service speaks.
 * - `openai`   — OpenAI-style: POST /v1/audio/transcriptions (multipart, model
 *                in the form, response_format=verbose_json), health via
 *                GET /v1/models, no model-status. The URL may be the server
 *                root or already end in /v1 (OpenAI SDK base_url style).
 *
 * Precedence — ENV WINS, field by field (same rule as VOICECAST_ASR_HOST=0):
 *   provider: VOICECAST_ASR_PROVIDER > (VOICECAST_ASR_URLS|VOICE_ASR_URLS set ⇒
 *             external, the pre-provider behavior) > settings.asrProvider > local
 *   urls:     VOICECAST_ASR_URLS > VOICE_ASR_URLS > settings.asrUrls
 *   api:      VOICECAST_ASR_API > settings.asrApi > voicecast (external only)
 *   key:      VOICECAST_ASR_KEY > settings.asrApiKey
 *   model:    VOICECAST_ASR_MODEL > VOICE_ASR_MODEL (local only) >
 *             settings.asrModel > default (local: large-v3-turbo; external
 *             voicecast: server default; external openai: whisper-1)
 *   port:     VOICECAST_ASR_PORT (local only; default 8701)
 *   language: VOICECAST_ASR_LANGUAGE > settings.asrLanguage > null
 *
 * Language — sent ONLY when set; unset (null) leaves every request exactly as
 * before, so each backend keeps its own default (our service: pt + its
 * Portuguese initial prompt, i.e. VOICE_ASR_LANGUAGE; OpenAI: auto-detect).
 * Accepts an ISO code, a name or a locale ("pt", "portuguese", "pt-BR" → "pt")
 * or "auto" (force auto-detection on both shapes). voicecast: ?language=<code>,
 * plus an empty ?initial_prompt= when the language isn't pt — otherwise the
 * service would still prime whisper with its PORTUGUESE prompt. openai: the
 * `language` form field (omitted for "auto" = OpenAI's auto-detect).
 *
 * Misconfiguration — REFUSE, never fall back silently:
 * - external with no usable URL → `error` set, no endpoints, no hosting.
 *   Transcription fails with that message instead of quietly running the
 *   local GPU model the user opted out of.
 * - unknown provider, api or language value → same refusal (an unusable
 *   language must not silently become auto-detect).
 * - api=openai while the provider was never chosen (default local) → refused:
 *   the user clearly meant an external backend and forgot asrProvider; running
 *   the local model instead would be exactly the silent fallback we reject.
 *   An EXPLICIT provider=local just ignores the api field (with a warning).
 * - external with no key → WARNING only: keyless remote endpoints are the
 *   pre-existing VOICECAST_ASR_URLS use case; a server that needs a key
 *   answers 401/403 and the client names the key variable in the error.
 */
import { asrSwitch, type AsrSwitchSource } from "./asr-host-logic";
import { parseLanguageSetting } from "./asr-languages";

export const ASR_PROVIDERS = ["local", "external"] as const;
export type AsrProviderId = (typeof ASR_PROVIDERS)[number];

export const ASR_APIS = ["voicecast", "openai"] as const;
export type AsrApiId = (typeof ASR_APIS)[number];

/** Where an effective value came from. */
export type AsrConfigSource = "env" | "settings" | "default";

export const DEFAULT_LOCAL_MODEL = "large-v3-turbo";
/** Safe per-request upload budget for the openai api: OpenAI rejects files
 *  over 25 MB (413); 24 MB (decimal) stays under either reading of "25 MB"
 *  with room for the multipart envelope. Longer audio is chunked
 *  (src/shared/asr-chunking.ts). The voicecast api has no cap (null). */
export const OPENAI_MAX_UPLOAD_BYTES = 24_000_000;
/** OpenAI's only transcription model that returns verbose_json (segments + word timings). */
export const DEFAULT_OPENAI_MODEL = "whisper-1";
export const DEFAULT_LOCAL_PORT = 8701;

/** Settings keys this module reads (subset of AppSettings; kept structural so
 *  the module has no dependency on the fs-backed settings.ts). */
export interface AsrProviderSettings {
  asrHost?: boolean;
  asrProvider?: string;
  asrApi?: string;
  asrUrls?: string[];
  asrModel?: string;
  asrApiKey?: string;
  asrLanguage?: string;
}

/** Env shape — process.env is assignable to this. */
export type AsrEnv = Readonly<Record<string, string | undefined>>;

export interface AsrEndpoint {
  /** Label for logs/UI — never contains credentials. */
  name: string;
  /** Base URL without trailing slash. */
  baseUrl: string;
  health: string;
  /** voicecast: includes `?model=` when a model must be requested explicitly;
   *  openai: the model goes in the multipart form instead. */
  transcribe: string;
  /** null = the api has no model-status concept (openai). */
  modelStatus: string | null;
}

export interface AsrProviderConfig {
  /** Requested provider (null only when the requested value is unknown). */
  provider: AsrProviderId | null;
  providerSource: AsrConfigSource;
  /** HTTP shape of the endpoints (adapter); local is always voicecast. Null only
   *  when the requested value is unknown (refused). */
  api: AsrApiId | null;
  apiSource: AsrConfigSource;
  /** Endpoints in failover order. Empty ⇔ `error` is set. */
  endpoints: AsrEndpoint[];
  /** Effective model; null = external server's default. */
  model: string | null;
  modelSource: AsrConfigSource;
  /** Largest audio upload per request; above it the audio is chunked. null = no cap. */
  maxUploadBytes: number | null;
  /** ISO 639-1 code or "auto"; null = not set → nothing sent, backend default. */
  language: string | null;
  languageSource: AsrConfigSource;
  /** Bearer key for external endpoints. MAIN PROCESS ONLY — never send to the
   *  renderer or logs (AsrHostStatus exposes `hasKey`). */
  apiKey: string | null;
  /** Port of the local service (meaningful for provider=local). */
  port: number;
  /** Local model switch (VOICECAST_ASR_HOST=0 / settings.asrHost). */
  hostSwitch: { enabled: boolean; source: AsrSwitchSource };
  /** Do WE spawn/supervise the vendored backend? */
  hostLocal: boolean;
  /** Refusal reason — when set, nothing is called and nothing is hosted. */
  error: string | null;
  /** Non-fatal config problems (safe to log/show: no secrets). */
  warnings: string[];
}

const nonEmpty = (v: string | undefined | null): string | undefined => {
  const t = v?.trim();
  return t ? t : undefined;
};

function isProvider(v: string): v is AsrProviderId {
  return (ASR_PROVIDERS as readonly string[]).includes(v);
}

function isApi(v: string): v is AsrApiId {
  return (ASR_APIS as readonly string[]).includes(v);
}

function isLoopback(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/**
 * Parses a URL list: comma-separated string (env) or array (settings). Each
 * item is `url` or `name|url`. Invalid, non-http(s) or credentialed
 * (`user:pass@`) items are dropped with a warning that never echoes secrets.
 */
export function parseAsrUrls(
  raw: string | readonly string[] | undefined,
  warnings: string[] = [],
): { name: string; baseUrl: string }[] {
  if (raw === undefined) return [];
  const items = (typeof raw === "string" ? raw.split(",") : raw)
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter(Boolean);
  const out: { name: string; baseUrl: string }[] = [];
  for (const item of items) {
    const bar = item.indexOf("|");
    const label = bar >= 0 ? item.slice(0, bar).trim() : "";
    const urlText = (bar >= 0 ? item.slice(bar + 1) : item).trim();
    let u: URL;
    try {
      u = new URL(urlText);
    } catch {
      warnings.push(`ignoring invalid ASR URL entry${label ? ` "${label}"` : ""}`);
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      warnings.push(`ignoring ASR URL with unsupported scheme ${u.protocol}`);
      continue;
    }
    if (u.username || u.password) {
      // fetch() rejects credentialed URLs, and they would leak into logs
      warnings.push(
        `ignoring ASR URL with embedded credentials (${u.protocol}//${u.host}) — use VOICECAST_ASR_KEY / settings asrApiKey`,
      );
      continue;
    }
    const baseUrl = u.href.replace(/\/+$/, "");
    // the default NAME drops ?query/#hash: names reach logs, error messages and
    // spans, and some servers take a token in the query (the request still
    // uses the full baseUrl)
    const safeName = `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, "");
    out.push({ name: label || safeName, baseUrl });
  }
  return out;
}

function buildEndpoint(
  api: AsrApiId,
  name: string,
  baseUrl: string,
  requestModel: string | null,
  language: string | null,
): AsrEndpoint {
  if (api === "openai") {
    // accept both "https://host" and "https://host/v1" (SDK base_url style)
    const root = baseUrl.replace(/\/v1$/, "");
    return {
      name,
      baseUrl,
      health: `${root}/v1/models`,
      transcribe: `${root}/v1/audio/transcriptions`,
      modelStatus: null,
    };
  }
  const enc = encodeURIComponent;
  const modelQ = requestModel ? [`model=${enc(requestModel)}`] : [];
  const transcribeQ = [...modelQ];
  if (language) {
    transcribeQ.push(`language=${enc(language)}`);
    // the service's default initial prompt is Portuguese: switch it off when
    // the chosen language isn't pt (empty prompt = no priming)
    if (language !== "pt") transcribeQ.push("initial_prompt=");
  }
  const qs = (parts: string[]) => (parts.length ? `?${parts.join("&")}` : "");
  return {
    name,
    baseUrl,
    health: `${baseUrl}/health`,
    transcribe: `${baseUrl}/v1/transcribe${qs(transcribeQ)}`,
    modelStatus: `${baseUrl}/v1/model-status${qs(modelQ)}`,
  };
}

function resolvePort(env: AsrEnv, warnings: string[]): number {
  const raw = nonEmpty(env.VOICECAST_ASR_PORT);
  if (raw === undefined) return DEFAULT_LOCAL_PORT;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0 && n < 65536) return n;
  warnings.push(`VOICECAST_ASR_PORT="${raw}" is not a valid port — using ${DEFAULT_LOCAL_PORT}`);
  return DEFAULT_LOCAL_PORT;
}

/** Resolves the effective ASR configuration. Pure and total: never throws. */
export function resolveAsrProvider(
  settings: AsrProviderSettings | null | undefined,
  env: AsrEnv,
): AsrProviderConfig {
  const s = settings ?? {};
  const warnings: string[] = [];
  const envUrls = nonEmpty(env.VOICECAST_ASR_URLS) ?? nonEmpty(env.VOICE_ASR_URLS);
  const hostSwitch = asrSwitch({
    envOff: env.VOICECAST_ASR_HOST === "0",
    settingsOn: typeof s.asrHost === "boolean" ? s.asrHost : undefined,
  });
  const port = resolvePort(env, warnings);

  // ── provider ──
  let requested: string;
  let providerSource: AsrConfigSource;
  const envProvider = nonEmpty(env.VOICECAST_ASR_PROVIDER);
  const settingsProvider = typeof s.asrProvider === "string" ? nonEmpty(s.asrProvider) : undefined;
  if (envProvider) {
    requested = envProvider.toLowerCase();
    providerSource = "env";
  } else if (envUrls) {
    requested = "external"; // legacy: URLs in env always meant "external, don't host"
    providerSource = "env";
  } else if (settingsProvider) {
    requested = settingsProvider.toLowerCase();
    providerSource = "settings";
  } else {
    requested = "local";
    providerSource = "default";
  }
  if (providerSource === "env" && settingsProvider && settingsProvider.toLowerCase() !== requested) {
    warnings.push(
      `settings asrProvider="${settingsProvider}" overridden by env (${envProvider ? "VOICECAST_ASR_PROVIDER" : "VOICECAST_ASR_URLS"})`,
    );
  }

  // ── api (adapter) ──
  const envApi = nonEmpty(env.VOICECAST_ASR_API);
  const settingsApi = typeof s.asrApi === "string" ? nonEmpty(s.asrApi) : undefined;
  const requestedApi = (envApi ?? settingsApi ?? "voicecast").toLowerCase();
  const apiSource: AsrConfigSource = envApi ? "env" : settingsApi ? "settings" : "default";
  const apiVar = envApi ? "VOICECAST_ASR_API" : "settings asrApi";

  // ── language ──
  const envLang = nonEmpty(env.VOICECAST_ASR_LANGUAGE);
  const settingsLang = typeof s.asrLanguage === "string" ? nonEmpty(s.asrLanguage) : undefined;
  const rawLang = envLang ?? settingsLang;
  const languageSource: AsrConfigSource = envLang ? "env" : settingsLang ? "settings" : "default";
  const language = rawLang === undefined ? null : parseLanguageSetting(rawLang);

  const refuse = (error: string): AsrProviderConfig => ({
    provider: isProvider(requested) ? requested : null,
    providerSource,
    api: isApi(requestedApi) ? requestedApi : null,
    apiSource,
    endpoints: [],
    maxUploadBytes: null,
    model: null,
    modelSource: "default",
    language: null,
    languageSource,
    apiKey: null,
    port,
    hostSwitch,
    hostLocal: false,
    error,
    warnings,
  });

  if (!isProvider(requested)) {
    return refuse(
      `unknown ASR provider "${requested}" (from ${providerSource}) — expected one of: ${ASR_PROVIDERS.join(", ")}`,
    );
  }
  if (requested === "local" && providerSource !== "default") {
    // explicit local: the api field doesn't apply (our service speaks voicecast only)
    if (requestedApi !== "voicecast") {
      warnings.push(`${apiVar}="${requestedApi}" ignored: provider is local (the local service speaks voicecast)`);
    }
  } else if (!isApi(requestedApi)) {
    return refuse(`unknown ASR api "${requestedApi}" (from ${apiVar}) — expected one of: ${ASR_APIS.join(", ")}`);
  } else if (requested === "local" && requestedApi !== "voicecast") {
    return refuse(
      `${apiVar}="${requestedApi}" needs an external provider, but none was chosen — set asrProvider/VOICECAST_ASR_PROVIDER=external and its URL (refusing rather than running the local model)`,
    );
  }
  const api: AsrApiId = requested === "local" ? "voicecast" : (requestedApi as AsrApiId);
  if (rawLang !== undefined && language === null) {
    return refuse(
      `unknown ASR language "${rawLang}" (from ${envLang ? "VOICECAST_ASR_LANGUAGE" : "settings asrLanguage"}) — use an ISO code like "pt"/"en", a name, or "auto"`,
    );
  }
  const envServiceLang = nonEmpty(env.VOICE_ASR_LANGUAGE);
  if (language && requested === "local" && envServiceLang && envServiceLang.toLowerCase() !== language) {
    warnings.push(`VOICE_ASR_LANGUAGE="${envServiceLang}" (service default) overridden per request by language "${language}"`);
  }

  // ── model ──
  const settingsModel = typeof s.asrModel === "string" ? nonEmpty(s.asrModel) : undefined;
  let model: string | null;
  let modelSource: AsrConfigSource;
  const envModel =
    nonEmpty(env.VOICECAST_ASR_MODEL) ?? (requested === "local" ? nonEmpty(env.VOICE_ASR_MODEL) : undefined);
  if (envModel) {
    model = envModel;
    modelSource = "env";
  } else if (settingsModel) {
    model = settingsModel;
    modelSource = "settings";
  } else {
    model = requested === "local" ? DEFAULT_LOCAL_MODEL : api === "openai" ? DEFAULT_OPENAI_MODEL : null;
    modelSource = "default";
  }
  // voicecast: only ask for a model on the wire when someone chose one (the
  // default keeps the service's own default, no ?model=). openai: the form's
  // model field is mandatory, so it's always sent (buildTranscribeRequest).
  const requestModel = modelSource === "default" ? null : model;
  if (api === "openai" && model && /^gpt-4o/i.test(model)) {
    warnings.push(
      `model "${model}" may not support response_format=verbose_json (OpenAI: only whisper-1 returns segments/word timings)`,
    );
  }

  if (requested === "local") {
    if (envUrls) warnings.push("VOICECAST_ASR_URLS/VOICE_ASR_URLS ignored: VOICECAST_ASR_PROVIDER=local");
    return {
      provider: "local",
      providerSource,
      api,
      apiSource,
      endpoints: [buildEndpoint(api, "local", `http://127.0.0.1:${port}`, requestModel, language)],
      maxUploadBytes: null,
      model,
      modelSource,
      language,
      languageSource,
      apiKey: null,
      port,
      hostSwitch,
      hostLocal: hostSwitch.enabled,
      error: null,
      warnings,
    };
  }

  // ── external ──
  const urlsFrom = envUrls !== undefined ? "env" : "settings";
  const parsed = parseAsrUrls(envUrls ?? (Array.isArray(s.asrUrls) ? s.asrUrls : undefined), warnings);
  if (parsed.length === 0) {
    return refuse(
      urlsFrom === "env"
        ? "ASR provider is external but VOICECAST_ASR_URLS has no valid http(s) URL — refusing (no fallback to local)"
        : "ASR provider is external but no URL is configured (settings asrUrls or env VOICECAST_ASR_URLS) — refusing (no fallback to local)",
    );
  }
  const settingsKey = typeof s.asrApiKey === "string" ? nonEmpty(s.asrApiKey) : undefined;
  const apiKey = nonEmpty(env.VOICECAST_ASR_KEY) ?? settingsKey ?? null;
  if (!apiKey) {
    warnings.push("external ASR without a key (VOICECAST_ASR_KEY / settings asrApiKey) — requests go unauthenticated");
  } else {
    for (const p of parsed) {
      const u = new URL(p.baseUrl);
      if (u.protocol === "http:" && !isLoopback(u.hostname)) {
        warnings.push(`ASR key is sent over plain http to ${p.name} — use https`);
      }
    }
  }
  return {
    provider: "external",
    providerSource,
    api,
    apiSource,
    endpoints: parsed.map((p) => buildEndpoint(api, p.name, p.baseUrl, requestModel, language)),
    maxUploadBytes: api === "openai" ? OPENAI_MAX_UPLOAD_BYTES : null,
    model,
    modelSource,
    language,
    languageSource,
    apiKey,
    port,
    hostSwitch,
    hostLocal: false,
    error: null,
    warnings,
  };
}

/** Request headers for an ASR call (bearer key only for external). */
export function asrRequestHeaders(cfg: Pick<AsrProviderConfig, "provider" | "apiKey">): Record<string, string> {
  return cfg.provider === "external" && cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {};
}
