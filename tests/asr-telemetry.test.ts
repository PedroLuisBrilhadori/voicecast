/**
 * ASR telemetry (src/shared/asr-telemetry.ts) — PURE recording: the real
 * pipeline runs against a MOCKED fetch, reports through `observe`, the
 * recorder summarizes, and the metrics land on the real lazy telemetry core
 * with a FAKE meter. Plus the label policy (closed sets; no URL/key/model/
 * host ever as a label value) and span-end attributes through the worker.
 * No network, no electron.
 */
import { describe, expect, it, vi } from "vitest";
import { transcribeWith, type FetchLike } from "../src/shared/asr-adapters";
import { transcribeAudio } from "../src/shared/asr-chunking";
import { resolveAsrProvider, type AsrProviderConfig } from "../src/shared/asr-provider";
import {
  ASR_METRICS,
  asrSpanEndAttributes,
  asrSpanStartAttributes,
  closed,
  createAsrRecorder,
  errorKindForException,
  errorKindForStatus,
  recordAsrTranscription,
  spanSafeModel,
  type AsrTranscriptionSummary,
} from "../src/shared/asr-telemetry";
import { createTelemetryCore, type Attributes, type MeterLike } from "../src/shared/telemetry-core";
import { runTelemetryWorker, type SpanLike, type TracerLike } from "../src/shared/telemetry-worker";
import type { TelemetryWorkerInbound, TelemetryWorkerOutbound } from "../src/shared/telemetry-protocol";

const KEY = "sk-SECRET-telemetry-42";
const instant = { sleep: async () => {} };
const VERBOSE = { text: "ok", language: "portuguese", segments: [{ start: 0, end: 1, text: "ok", avg_logprob: -0.1 }], words: [] };

function wav(seconds: number, sampleRate = 8000): Uint8Array {
  const data = seconds * sampleRate * 2;
  const b = Buffer.alloc(44 + data);
  b.write("RIFF", 0); b.writeUInt32LE(36 + data, 4); b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(data, 40);
  return new Uint8Array(b);
}

const openai = (urls = "oa|https://a.example/v1", extra: Record<string, string> = {}) =>
  resolveAsrProvider({}, { VOICECAST_ASR_URLS: urls, VOICECAST_ASR_API: "openai", VOICECAST_ASR_KEY: KEY, ...extra });

/** Runs the real pipeline with a recorder attached; returns the summary. */
async function run(
  cfg: AsrProviderConfig,
  fetch: FetchLike,
  audio = { bytes: wav(2), filename: "a.wav" },
  opts: { overlapS?: number } = {},
): Promise<AsrTranscriptionSummary> {
  const rec = createAsrRecorder(cfg);
  let ok = false;
  try {
    await transcribeAudio(cfg, audio, { fetch, ...instant, observe: rec.observe }, opts);
    ok = true;
  } catch {}
  return rec.finish({ ok }, 1234);
}
const answer = (status: number, body: unknown = {}) => () =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
function seq(...steps: (() => Response | Promise<Response>)[]): FetchLike {
  return vi.fn(async () => {
    const s = steps.shift();
    if (!s) throw new Error("unexpected extra call");
    return s();
  });
}
const netError = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

describe("error classification", () => {
  it("status → kind", () => {
    expect([401, 403, 408, 413, 429, 400, 422, 500, 503, 302].map(errorKindForStatus)).toEqual([
      "auth", "auth", "timeout", "too_large", "rate_limited", "client_error", "client_error", "server_error", "server_error", "other",
    ]);
  });
  it("exception → kind", () => {
    expect(errorKindForException(new DOMException("x", "TimeoutError"))).toBe("timeout");
    expect(errorKindForException(netError("ECONNREFUSED"))).toBe("network");
    expect(errorKindForException(new Error("boom"))).toBe("other");
  });
});

describe("recorder — summaries from real pipeline runs (mocked fetch)", () => {
  it("ok, single request: 1 chunk, 1 attempt, bytes and audio seconds from the wav", async () => {
    const audio = { bytes: wav(2), filename: "a.wav" };
    const s = await run(openai(), seq(() => Response.json(VERBOSE)), audio);
    expect(s).toMatchObject({
      provider: "external", api: "openai", outcome: "ok", errorKind: null, chunks: 1, attempts: 1, retries: 0,
      failovers: 0, uploadedBytes: audio.bytes.length, audioBytes: audio.bytes.length, audioSeconds: 2,
      elapsedS: 1.234, endpointIndex: 1, endpointHost: "a.example", endpointCount: 1, model: "whisper-1", hasKey: true,
    });
  });

  it("retries: 503, 429, 200 → 3 attempts, reasons counted, every attempt's bytes uploaded", async () => {
    const audio = { bytes: wav(2), filename: "a.wav" };
    const s = await run(openai(), seq(answer(503), answer(429), () => Response.json(VERBOSE)), audio);
    expect(s).toMatchObject({ outcome: "ok", attempts: 3, retries: 2, retryReasons: { server_error: 1, rate_limited: 1 } });
    expect(s.uploadedBytes).toBe(3 * audio.bytes.length);
  });

  it("failover: first endpoint exhausted → second answers (last endpoint = #2, its host only)", async () => {
    const cfg = openai("a|https://a.example/v1?token=SECRET,b|https://b.example:8443/asr");
    const s = await run(cfg, seq(answer(500), answer(500), answer(500), () => Response.json(VERBOSE)));
    expect(s).toMatchObject({ outcome: "ok", failovers: 1, attempts: 4, retries: 2, endpointIndex: 2, endpointHost: "b.example:8443" });
  });

  it("chunked: chunk count and the sum of the slices uploaded", async () => {
    const cfg = { ...openai(), maxUploadBytes: 120_000 };
    const fetch: FetchLike = vi.fn(async () => Response.json(VERBOSE));
    const s = await run(cfg, fetch, { bytes: wav(20), filename: "s.wav" }, { overlapS: 2 });
    expect(s).toMatchObject({ outcome: "ok", chunks: 4, attempts: 4, audioSeconds: 20 });
    expect(s.uploadedBytes).toBe(4 * (44 + 6.5 * 16000)); // 4 equal 6.5 s windows
  });

  it.each([
    ["401", seq(answer(401)), "auth"],
    ["429 insufficient_quota (not retried)", seq(answer(429, { error: { code: "insufficient_quota" } })), "rate_limited"],
    ["413", seq(answer(413)), "too_large"],
    ["5xx exhausted", seq(answer(502), answer(502), answer(502)), "server_error"],
    ["refused connection", seq(() => Promise.reject(netError("ECONNREFUSED"))), "network"],
    ["our timeout", seq(() => Promise.reject(new DOMException("t", "TimeoutError"))), "timeout"],
    ["non-verbose body", seq(() => Response.json({ nope: 1 })), "bad_response"],
  ] as const)("failure %s → outcome failed, error_kind %s", async (_n, fetch, kind) => {
    const s = await run(openai(), fetch);
    expect(s).toMatchObject({ outcome: "failed", errorKind: kind });
  });

  it("over the cap and not wav → not_splittable, nothing uploaded", async () => {
    const cfg = { ...openai(), maxUploadBytes: 100 };
    const s = await run(cfg, vi.fn(), { bytes: new Uint8Array(500), filename: "a.webm" });
    expect(s).toMatchObject({ outcome: "failed", errorKind: "not_splittable", attempts: 0, uploadedBytes: 0, audioSeconds: null });
  });

  it("refused config → outcome refused, nothing counted as sent", async () => {
    const cfg = resolveAsrProvider({}, { VOICECAST_ASR_PROVIDER: "external" });
    const s = await run(cfg, vi.fn());
    expect(s).toMatchObject({ outcome: "refused", errorKind: "refused", chunks: 0, attempts: 0, endpointIndex: 0, endpointHost: null });
  });

  it("parallel chunks: the FIRST give-up is the cause, even if a sibling's failure lands after it", () => {
    const rec = createAsrRecorder(openai());
    rec.observe({ type: "attempt", endpointIndex: 0, bytes: 10, ok: false, status: 401, errorKind: "auth" });
    rec.observe({ type: "failed", errorKind: "auth" }); // chunk 2 gives up → transcription fails
    rec.observe({ type: "attempt", endpointIndex: 0, bytes: 10, ok: false, status: 503, errorKind: "server_error" }); // raced in
    rec.observe({ type: "failed", errorKind: "server_error" });
    expect(rec.finish({ ok: false }, 0).errorKind).toBe("auth");
  });

  it("a throwing observer never breaks the transcription", async () => {
    const t = await transcribeWith(openai(), { bytes: wav(1), filename: "a.wav" }, {
      fetch: seq(() => Response.json(VERBOSE)),
      observe: () => {
        throw new Error("telemetry bug");
      },
    });
    expect(t.text).toBe("ok");
  });
});

// ── metrics on the real lazy core with a fake meter ──────────────────

function fakeMeter() {
  const points: { kind: "counter" | "histogram"; name: string; n: number; attrs: Attributes }[] = [];
  const meter: MeterLike = {
    createCounter: (name) => ({ add: (n, attrs) => void points.push({ kind: "counter", name, n, attrs: attrs ?? {} }) }),
    createHistogram: (name) => ({ record: (n, attrs) => void points.push({ kind: "histogram", name, n, attrs: attrs ?? {} }) }),
  };
  return { meter, points };
}
function coreWithFakeMeter() {
  const core = createTelemetryCore();
  const m = fakeMeter();
  core.setMeter(m.meter);
  return { core, points: m.points };
}

describe("recordAsrTranscription — metrics", () => {
  it("a retried, failed-over transcription → exact series", async () => {
    const cfg = openai("a|https://a.example/v1,b|https://b.example/v1");
    const s = await run(cfg, seq(answer(503), answer(503), answer(503), answer(429), () => Response.json(VERBOSE)));
    const { core, points } = coreWithFakeMeter();
    recordAsrTranscription(core, s);
    const base = { provider: "external", api: "openai" };
    const bytes = s.uploadedBytes;
    expect(points).toEqual([
      { kind: "counter", name: ASR_METRICS.transcriptions[0], n: 1, attrs: { ...base, outcome: "ok", error_kind: "none", chunked: false } },
      { kind: "histogram", name: ASR_METRICS.seconds[0], n: 1.234, attrs: { ...base, outcome: "ok" } },
      { kind: "histogram", name: ASR_METRICS.audioSeconds[0], n: 2, attrs: base },
      { kind: "counter", name: ASR_METRICS.chunks[0], n: 1, attrs: base },
      { kind: "counter", name: ASR_METRICS.uploadedBytes[0], n: bytes, attrs: base },
      { kind: "counter", name: ASR_METRICS.retries[0], n: 2, attrs: { ...base, reason: "server_error" } },
      { kind: "counter", name: ASR_METRICS.retries[0], n: 1, attrs: { ...base, reason: "rate_limited" } },
      { kind: "counter", name: ASR_METRICS.failovers[0], n: 1, attrs: base },
    ]);
  });

  it("refused → only the outcome counter and the duration (nothing was sent)", async () => {
    const s = await run(resolveAsrProvider({ asrProvider: "bogus" }, {}), vi.fn());
    const { core, points } = coreWithFakeMeter();
    recordAsrTranscription(core, s);
    expect(points.map((p) => [p.name, p.attrs])).toEqual([
      [ASR_METRICS.transcriptions[0], { provider: "unknown", api: "voicecast", outcome: "refused", error_kind: "refused", chunked: false }],
      [ASR_METRICS.seconds[0], { provider: "unknown", api: "voicecast", outcome: "refused" }],
    ]);
  });

  it("before the meter is attached, emits are dropped without throwing (lazy core)", async () => {
    const core = createTelemetryCore();
    const s = await run(openai(), seq(() => Response.json(VERBOSE)));
    expect(() => recordAsrTranscription(core, s)).not.toThrow();
  });

  it("closed(): non-members fall back", () => {
    expect(closed("openai", ["openai"], "unknown")).toBe("openai");
    expect(closed("https://evil", ["openai"], "unknown")).toBe("unknown");
    expect(closed(null, ["openai"], "unknown")).toBe("unknown");
  });
});

describe("label policy — across hostile configs and outcomes", () => {
  const ALLOWED: Record<string, readonly (string | boolean)[]> = {
    provider: ["local", "external", "unknown"],
    api: ["voicecast", "openai", "unknown"],
    outcome: ["ok", "failed", "refused"],
    error_kind: ["none", "refused", "auth", "rate_limited", "too_large", "client_error", "server_error", "timeout", "network", "bad_response", "not_splittable", "other"],
    chunked: [true, false],
    reason: ["rate_limited", "server_error", "timeout", "network", "other"],
  };
  const SECRETS = [KEY, "SECRET", "token=", "/home/alice", "evil.example", "https://", "http://", "gpu-box-7", "whisper-alice"];

  const scenarios: [string, AsrProviderConfig, FetchLike, { bytes: Uint8Array; filename: string }?, { overlapS?: number }?][] = [
    ["query token + key, retries + failover", openai("https://evil.example/v1?token=SECRET,gpu-box-7|http://10.1.2.3:9000"),
      seq(answer(503), answer(503), answer(503), answer(401))],
    ["local model path", resolveAsrProvider({ asrModel: "/home/alice/models/whisper-alice" }, {}), seq(() => Response.json({ text: "x" }))],
    ["HF model id, language", resolveAsrProvider({ asrModel: "whisper-alice/custom", asrLanguage: "pt" }, {}), seq(() => Response.json({ text: "x" }))],
    ["network error", openai("https://evil.example"), seq(() => Promise.reject(netError("ECONNRESET")), () => Promise.reject(netError("ECONNREFUSED")))],
    ["chunked", { ...openai("https://evil.example/v1?token=SECRET"), maxUploadBytes: 120_000 }, vi.fn(async () => Response.json(VERBOSE)), { bytes: wav(20), filename: "s.wav" }, { overlapS: 2 }],
    ["refused unknown api", resolveAsrProvider({}, { VOICECAST_ASR_URLS: "https://evil.example?token=SECRET", VOICECAST_ASR_API: "https://evil.example" }), vi.fn()],
  ];

  it.each(scenarios)("%s: label keys/values from closed sets; no secret in labels or span attributes", async (_n, cfg, fetch, audio, opts) => {
    const s = await run(cfg, fetch, audio, opts);
    const { core, points } = coreWithFakeMeter();
    recordAsrTranscription(core, s);
    expect(points.length).toBeGreaterThan(0);
    for (const p of points) {
      for (const [k, v] of Object.entries(p.attrs)) {
        expect(Object.keys(ALLOWED), `label key ${k}`).toContain(k);
        expect(ALLOWED[k], `${p.name} ${k}=${String(v)}`).toContain(v);
      }
    }
    const labelText = JSON.stringify(points.map((p) => p.attrs));
    for (const secret of SECRETS) expect(labelText).not.toContain(secret);

    const span = { ...asrSpanStartAttributes(cfg, 123), ...asrSpanEndAttributes(s) };
    const spanText = JSON.stringify(span);
    for (const secret of [KEY, "SECRET", "token=", "/home/alice", "https://", "http://", "gpu-box-7"]) {
      expect(spanText, secret).not.toContain(secret);
    }
  });

  it("span carries the richer detail: model id, language, endpoint position + host", async () => {
    const cfg = openai("a|https://a.example/v1,b|https://b.example:8443/asr", { VOICECAST_ASR_LANGUAGE: "pt" });
    const s = await run(cfg, seq(answer(500), answer(500), answer(500), () => Response.json(VERBOSE)));
    expect({ ...asrSpanStartAttributes(cfg, 64_044), ...asrSpanEndAttributes(s) }).toEqual({
      "asr.provider": "external", "asr.api": "openai", "asr.model": "whisper-1", "asr.language": "pt",
      "asr.endpoints": 2, "asr.has_key": true, "asr.audio_bytes": 64_044,
      "asr.outcome": "ok", "asr.error_kind": "none", "asr.chunks": 1, "asr.attempts": 4, "asr.retries": 2,
      "asr.failovers": 1, "asr.uploaded_bytes": s.uploadedBytes, "asr.endpoint.index": 2,
      "asr.endpoint.host": "b.example:8443", "asr.audio_seconds": 2,
    });
  });

  it("spanSafeModel masks local paths, keeps ids", () => {
    expect(["/m/x", "~/m", "./m", "../m", "C:\\m\\x", "\\\\srv\\m"].map(spanSafeModel)).toEqual(Array(6).fill("local-path"));
    expect(spanSafeModel("Systran/faster-whisper-large-v3")).toBe("Systran/faster-whisper-large-v3");
    expect(spanSafeModel(null)).toBe("server-default");
  });
});

// ── span-end attributes through the real worker loop (fake port/tracer) ─

describe("telemetry worker applies span-end attributes", () => {
  function port() {
    const listeners: ((m: TelemetryWorkerInbound) => void)[] = [];
    const outbox: TelemetryWorkerOutbound[] = [];
    return {
      outbox,
      on: (_e: "message", cb: (m: TelemetryWorkerInbound) => void) => void listeners.push(cb),
      postMessage: (m: TelemetryWorkerOutbound) => void outbox.push(m),
      send: (m: TelemetryWorkerInbound) => listeners.forEach((cb) => cb(m)),
    };
  }
  async function ready(withSetAttributes: boolean) {
    const p = port();
    const spans: { name: string; attrs: Attributes; endAttrs: Attributes; ended: boolean }[] = [];
    const tracer: TracerLike = {
      startSpan: (name, opts) => {
        const rec = { name, attrs: opts.attributes ?? {}, endAttrs: {} as Attributes, ended: false };
        spans.push(rec);
        const span: SpanLike = { recordException: () => {}, end: () => void (rec.ended = true) };
        if (withSetAttributes) span.setAttributes = (a) => void Object.assign(rec.endAttrs, a);
        return span;
      },
    };
    runTelemetryWorker(p, {
      initSdk: async () => ({ endpoint: "x", meter: fakeMeter().meter, tracer, shutdown: async () => {} }),
    });
    p.send({ type: "init" });
    await vi.waitFor(() => expect(p.outbox.some((m) => m.type === "ready")).toBe(true));
    return { p, spans };
  }

  it("span-end attrs reach the span before it ends", async () => {
    const { p, spans } = await ready(true);
    p.send({ type: "span-start", id: 1, name: "asr.transcribe", attrs: { "asr.provider": "external" }, startMs: 1 });
    p.send({ type: "span-end", id: 1, endMs: 2, attrs: { "asr.outcome": "ok", "asr.chunks": 4 } });
    expect(spans).toEqual([
      { name: "asr.transcribe", attrs: { "asr.provider": "external" }, endAttrs: { "asr.outcome": "ok", "asr.chunks": 4 }, ended: true },
    ]);
  });

  it("a minimal span without setAttributes (old fakes) still ends fine", async () => {
    const { p, spans } = await ready(false);
    p.send({ type: "span-start", id: 1, name: "x", attrs: {}, startMs: 1 });
    expect(() => p.send({ type: "span-end", id: 1, endMs: 2, attrs: { a: 1 } })).not.toThrow();
    expect(spans[0]!.ended).toBe(true);
  });
});
