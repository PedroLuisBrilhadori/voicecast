/**
 * ASR adapters (src/shared/asr-adapters.ts) — PURE request building, response
 * mapping and failover, driven by a MOCKED fetch. No electron, no network.
 */
import { describe, expect, it, vi } from "vitest";
import {
  buildTranscribeRequest,
  describeHttpError,
  fetchModelStatus,
  mapOpenAiVerboseJson,
  normalizeLanguage,
  probeHealthOnce,
  transcribeWith,
  type FetchLike,
} from "../src/shared/asr-adapters";
import { resolveAsrProvider } from "../src/shared/asr-provider";

const NOW = new Date("2026-11-27T12:00:00.000Z");
const AUDIO = { bytes: new Uint8Array([82, 73, 70, 70]), filename: "dictation.wav" };

const openaiCfg = (extra: Record<string, string> = {}) =>
  resolveAsrProvider(
    {},
    {
      VOICECAST_ASR_PROVIDER: "external",
      VOICECAST_ASR_API: "openai",
      VOICECAST_ASR_URLS: "oa|https://api.openai.example/v1",
      VOICECAST_ASR_KEY: "sk-test-KEY",
      ...extra,
    },
  );

/** whisper-1 verbose_json with both granularities, float noise included. */
const VERBOSE = {
  task: "transcribe",
  language: "portuguese",
  duration: 3.5,
  text: " Olá mundo. Tudo bem? ",
  segments: [
    { id: 0, seek: 0, start: 0.0, end: 1.8000000715255737, text: " Olá mundo.", tokens: [1, 2], temperature: 0,
      avg_logprob: -0.2, compression_ratio: 0.8, no_speech_prob: 0.01 },
    { id: 1, seek: 0, start: 1.8000000715255737, end: 3.4, text: " Tudo bem?", tokens: [3], temperature: 0,
      avg_logprob: -0.9, compression_ratio: 0.8, no_speech_prob: 0.02 },
  ],
  words: [
    { word: "Olá", start: 0.0, end: 0.6000000238418579 },
    { word: "mundo", start: 0.6000000238418579, end: 1.5 },
    { word: "Tudo", start: 1.9, end: 2.4 },
    { word: " bem ", start: 2.4, end: 3.1 },
  ],
};

type Call = { url: string; init?: RequestInit };
function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: FetchLike = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  });
  return { fetch, calls };
}

describe("buildTranscribeRequest — openai shape", () => {
  it("POST /v1/audio/transcriptions, multipart file + model + verbose_json + both granularities, bearer", async () => {
    const cfg = openaiCfg();
    const req = buildTranscribeRequest(cfg, cfg.endpoints[0], AUDIO);
    expect(req.url).toBe("https://api.openai.example/v1/audio/transcriptions"); // no /v1/v1
    expect(req.init.method).toBe("POST");
    expect(req.init.headers).toEqual({ Authorization: "Bearer sk-test-KEY" });
    const form = req.init.body;
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.getAll("timestamp_granularities[]")).toEqual(["word", "segment"]);
    const file = form.get("file") as File;
    expect(file.name).toBe("dictation.wav");
    expect(file.type).toBe("audio/wav");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(AUDIO.bytes);
    expect([...form.keys()].sort()).toEqual(
      ["file", "model", "response_format", "timestamp_granularities[]", "timestamp_granularities[]"].sort(),
    );
  });

  it("chosen model goes in the form, never in the URL", () => {
    const cfg = openaiCfg({ VOICECAST_ASR_MODEL: "Systran/faster-whisper-large-v3" });
    const req = buildTranscribeRequest(cfg, cfg.endpoints[0], AUDIO);
    expect(req.init.body.get("model")).toBe("Systran/faster-whisper-large-v3");
    expect(req.url).not.toContain("model");
  });

  it("no key → no Authorization header", () => {
    const cfg = resolveAsrProvider(
      { asrProvider: "external", asrApi: "openai", asrUrls: ["http://127.0.0.1:8000"] },
      {},
    );
    expect(buildTranscribeRequest(cfg, cfg.endpoints[0], AUDIO).init.headers).toEqual({});
  });
});

describe("buildTranscribeRequest — voicecast shape (unchanged)", () => {
  it("POST /v1/transcribe, file only, ?model= only when chosen", () => {
    const cfg = resolveAsrProvider({ asrModel: "medium" }, {});
    const req = buildTranscribeRequest(cfg, cfg.endpoints[0], AUDIO);
    expect(req.url).toBe("http://127.0.0.1:8701/v1/transcribe?model=medium");
    expect([...req.init.body.keys()]).toEqual(["file"]);
    expect((req.init.body.get("file") as File).type).toBe("audio/webm"); // legacy content-type kept
    expect(req.init.headers).toEqual({});
  });
});

describe("mapOpenAiVerboseJson", () => {
  it("verbose_json → Transcript (trimmed text, ISO language, rounded times, segment confidence)", () => {
    const t = mapOpenAiVerboseJson(VERBOSE, { model: "whisper-1", now: NOW });
    expect(t).toEqual({
      text: "Olá mundo. Tudo bem?",
      language: "pt",
      words: [
        { w: "Olá", start: 0, end: 0.6, p: 0.819 },
        { w: "mundo", start: 0.6, end: 1.5, p: 0.819 },
        { w: "Tudo", start: 1.9, end: 2.4, p: 0.407 },
        { w: "bem", start: 2.4, end: 3.1, p: 0.407 },
      ],
      segments: [
        { start: 0, end: 1.8, text: "Olá mundo.", avg_logprob: -0.2 },
        { start: 1.8, end: 3.4, text: "Tudo bem?", avg_logprob: -0.9 },
      ],
      model: "whisper-1",
      transcribedAt: "2026-11-27T12:00:00.000Z",
      wordConfidence: "segment",
    });
  });

  it("NO words returned → words stay EMPTY (no synthesized timings), segments keep real timings", () => {
    const { words: _omit, ...noWords } = VERBOSE;
    const t = mapOpenAiVerboseJson(noWords, { model: "whisper-1", now: NOW });
    expect(t.words).toEqual([]);
    expect(t.segments).toHaveLength(2);
    expect(t.segments[1]).toEqual({ start: 1.8, end: 3.4, text: "Tudo bem?", avg_logprob: -0.9 });
    expect(t.text).toBe("Olá mundo. Tudo bem?");
  });

  it("words without any avg_logprob → p = 1 and wordConfidence 'none' (no fake signal claimed)", () => {
    const t = mapOpenAiVerboseJson(
      { text: "oi", segments: [{ start: 0, end: 1, text: "oi" }], words: [{ word: "oi", start: 0, end: 0.5 }] },
      { model: "whisper-1", now: NOW },
    );
    expect(t.words).toEqual([{ w: "oi", start: 0, end: 0.5, p: 1 }]);
    expect(t.wordConfidence).toBe("none");
    expect(t.segments[0]).not.toHaveProperty("avg_logprob");
  });

  it("a word between segments takes the NEAREST segment's confidence", () => {
    const t = mapOpenAiVerboseJson(
      {
        text: "a b",
        segments: [
          { start: 0, end: 1, text: "a", avg_logprob: 0 },
          { start: 5, end: 6, text: "b", avg_logprob: -2 },
        ],
        words: [{ word: "x", start: 4.5, end: 4.7 }],
      },
      { model: null, now: NOW },
    );
    expect(t.words[0].p).toBe(0.135); // exp(-2), segment 2 is closer
  });

  it("text-only body (json, not verbose_json) still maps: empty words/segments, language null", () => {
    const t = mapOpenAiVerboseJson({ text: "só texto" }, { model: "gpt-4o-transcribe", now: NOW });
    expect(t).toMatchObject({ text: "só texto", words: [], segments: [], language: null, model: "gpt-4o-transcribe" });
  });

  it("skips malformed words/segments instead of crashing", () => {
    const t = mapOpenAiVerboseJson(
      {
        text: "ok",
        segments: [null, { start: "0", end: 1, text: "bad" }, { start: 0, end: 1, text: "ok", avg_logprob: -0.1 }],
        words: [{ word: "", start: 0, end: 1 }, { word: "ok", start: 0 }, 7, { word: "ok", start: 0, end: 1 }],
      },
      { model: null, now: NOW },
    );
    expect(t.segments).toHaveLength(1);
    expect(t.words).toEqual([{ w: "ok", start: 0, end: 1, p: 0.905 }]);
  });

  it("non-verbose body (no text) → throws a clear error", () => {
    expect(() => mapOpenAiVerboseJson({ error: "x" }, { model: null, now: NOW })).toThrow(/verbose_json/);
    expect(() => mapOpenAiVerboseJson(null, { model: null, now: NOW })).toThrow(/no text/);
  });

  it("server-reported model wins over the requested one", () => {
    expect(mapOpenAiVerboseJson({ text: "", model: "real-model" }, { model: "asked", now: NOW }).model).toBe("real-model");
  });
});

describe("normalizeLanguage", () => {
  it("names → ISO, codes and locales pass through, unknown kept, empty → null", () => {
    expect(normalizeLanguage("portuguese")).toBe("pt");
    expect(normalizeLanguage("English")).toBe("en");
    expect(normalizeLanguage("haitian creole")).toBe("ht");
    expect(normalizeLanguage("castilian")).toBe("es");
    expect(normalizeLanguage("pt")).toBe("pt");
    expect(normalizeLanguage("pt-BR")).toBe("pt");
    expect(normalizeLanguage("klingon")).toBe("klingon");
    expect(normalizeLanguage("")).toBeNull();
    expect(normalizeLanguage(undefined)).toBeNull();
  });
});

describe("transcribeWith — mocked fetch", () => {
  it("openai: one POST to the right URL, verbose_json mapped", async () => {
    const { fetch, calls } = mockFetch(() => Response.json(VERBOSE));
    const t = await transcribeWith(openaiCfg(), AUDIO, { fetch, now: () => NOW });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.openai.example/v1/audio/transcriptions");
    expect((calls[0].init?.body as FormData).get("response_format")).toBe("verbose_json");
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
    expect(t.language).toBe("pt");
    expect(t.words).toHaveLength(4);
  });

  it("failover: first endpoint keeps 500-ing (retried, then given up) → second answers", async () => {
    const cfg = openaiCfg({ VOICECAST_ASR_URLS: "a|https://a.example,b|https://b.example" });
    const { fetch, calls } = mockFetch((url) =>
      url.startsWith("https://a.") ? new Response("boom", { status: 500 }) : Response.json(VERBOSE),
    );
    const waits: number[] = [];
    const t = await transcribeWith(cfg, AUDIO, { fetch, now: () => NOW, sleep: async (ms) => void waits.push(ms) });
    expect(calls.map((c) => c.url)).toEqual([
      "https://a.example/v1/audio/transcriptions",
      "https://a.example/v1/audio/transcriptions",
      "https://a.example/v1/audio/transcriptions",
      "https://b.example/v1/audio/transcriptions",
    ]);
    expect(waits).toEqual([5_000, 10_000]);
    expect(t.text).toBe("Olá mundo. Tudo bem?");
  });

  it("a non-verbose body fails over too, and the final error says why", async () => {
    const { fetch } = mockFetch(() => Response.json({ nope: true }));
    await expect(transcribeWith(openaiCfg(), AUDIO, { fetch })).rejects.toThrow(/ASR unavailable \(oa: .*verbose_json/);
  });

  it("401: names the key variable, includes OpenAI's message, scrubs an echoed key", async () => {
    const { fetch } = mockFetch(
      () =>
        new Response(JSON.stringify({ error: { message: "Incorrect API key provided: sk-test-KEY." } }), {
          status: 401,
        }),
    );
    const err = await transcribeWith(openaiCfg(), AUDIO, { fetch }).catch((e: Error) => e.message);
    expect(err).toMatch(/HTTP 401 from oa — key rejected \(VOICECAST_ASR_KEY/);
    expect(err).toMatch(/Incorrect API key provided: \*\*\*/);
    expect(err).not.toContain("sk-test-KEY");
  });

  it("refused config: throws before any fetch", async () => {
    const { fetch, calls } = mockFetch(() => Response.json(VERBOSE));
    const cfg = resolveAsrProvider({}, { VOICECAST_ASR_PROVIDER: "external", VOICECAST_ASR_API: "openai" });
    await expect(transcribeWith(cfg, AUDIO, { fetch })).rejects.toThrow(/ASR refused/);
    expect(calls).toEqual([]);
  });

  it("voicecast shape still maps our own response", async () => {
    const body = { text: "oi", language: "pt", words: [{ w: "oi", start: 0, end: 0.4, p: 0.9 }], segments: [], model: "m" };
    const { fetch, calls } = mockFetch(() => Response.json(body));
    const t = await transcribeWith(resolveAsrProvider({}, {}), AUDIO, { fetch, now: () => NOW });
    expect(calls[0].url).toBe("http://127.0.0.1:8701/v1/transcribe");
    expect(t).toEqual({ ...body, transcribedAt: NOW.toISOString(), wordConfidence: "word" });
  });
});

describe("health / model status per api", () => {
  it("openai health = GET /v1/models with the bearer key", async () => {
    const { fetch, calls } = mockFetch(() => Response.json({ data: [] }));
    expect(await probeHealthOnce(openaiCfg(), { fetch })).toEqual({ ok: true, source: "oa" });
    expect(calls[0].url).toBe("https://api.openai.example/v1/models");
    expect(calls[0].init?.headers).toEqual({ Authorization: "Bearer sk-test-KEY" });
  });

  it("openai health fails on 401 (bad key is not 'healthy')", async () => {
    const { fetch } = mockFetch(() => new Response("", { status: 401 }));
    expect(await probeHealthOnce(openaiCfg(), { fetch })).toEqual({ ok: false });
  });

  it("openai has no model-status: null without any request", async () => {
    const { fetch, calls } = mockFetch(() => Response.json({}));
    expect(await fetchModelStatus(openaiCfg(), { fetch })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("voicecast model-status still read", async () => {
    const { fetch, calls } = mockFetch(() => Response.json({ loaded: false, expected_load_s: 22 }));
    expect(await fetchModelStatus(resolveAsrProvider({}, {}), { fetch })).toEqual({ loaded: false, expectedLoadS: 22 });
    expect(calls[0].url).toBe("http://127.0.0.1:8701/v1/model-status");
  });
});

describe("describeHttpError", () => {
  const ext = { provider: "external" as const, apiKey: null };
  it("413 explains the upload cap", () => {
    expect(describeHttpError(ext, "oa", 413, "")).toMatch(/too large.*25 MB/);
  });
  it("FastAPI {detail} and plain-text bodies are surfaced, long ones truncated", () => {
    expect(describeHttpError(ext, "x", 503, JSON.stringify({ detail: "model loading" }))).toBe(
      "HTTP 503 from x: model loading",
    );
    expect(describeHttpError(ext, "x", 502, "a".repeat(500)).length).toBeLessThan(260);
  });
  it("no key + 401 → 'endpoint requires a key'", () => {
    expect(describeHttpError(ext, "x", 401, "")).toMatch(/endpoint requires a key/);
  });
});

describe("language on the wire (mocked fetch)", () => {
  it("openai + language set → `language` form field; everything else unchanged", async () => {
    const { fetch, calls } = mockFetch(() => Response.json(VERBOSE));
    await transcribeWith(openaiCfg({ VOICECAST_ASR_LANGUAGE: "portuguese" }), AUDIO, { fetch, now: () => NOW });
    const form = calls[0].init?.body as FormData;
    expect(form.get("language")).toBe("pt");
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(calls[0].url).toBe("https://api.openai.example/v1/audio/transcriptions");
  });

  it("openai + unset → NO language field (OpenAI keeps auto-detecting, as before)", async () => {
    const { fetch, calls } = mockFetch(() => Response.json(VERBOSE));
    await transcribeWith(openaiCfg(), AUDIO, { fetch, now: () => NOW });
    expect((calls[0].init?.body as FormData).has("language")).toBe(false);
  });

  it("openai + auto → NO language field (auto = OpenAI's own detection)", async () => {
    const { fetch, calls } = mockFetch(() => Response.json(VERBOSE));
    await transcribeWith(openaiCfg({ VOICECAST_ASR_LANGUAGE: "auto" }), AUDIO, { fetch, now: () => NOW });
    expect((calls[0].init?.body as FormData).has("language")).toBe(false);
  });

  it("voicecast + language set → query carries it, form stays file-only", async () => {
    const body = { text: "hello", language: "en", words: [], segments: [], model: "m" };
    const { fetch, calls } = mockFetch(() => Response.json(body));
    const t = await transcribeWith(resolveAsrProvider({ asrLanguage: "en" }, {}), AUDIO, { fetch, now: () => NOW });
    expect(calls[0].url).toBe("http://127.0.0.1:8701/v1/transcribe?language=en&initial_prompt=");
    expect([...(calls[0].init?.body as FormData).keys()]).toEqual(["file"]);
    expect(t.language).toBe("en");
  });

  it("voicecast + unset → same URL and form as before the setting existed", async () => {
    const { fetch, calls } = mockFetch(() => Response.json({ text: "" }));
    await transcribeWith(resolveAsrProvider({}, {}), AUDIO, { fetch, now: () => NOW });
    expect(calls[0].url).toBe("http://127.0.0.1:8701/v1/transcribe");
    expect([...(calls[0].init?.body as FormData).keys()]).toEqual(["file"]);
  });

  it("a refused language makes no request at all", async () => {
    const { fetch, calls } = mockFetch(() => Response.json(VERBOSE));
    await expect(
      transcribeWith(openaiCfg({ VOICECAST_ASR_LANGUAGE: "klingon" }), AUDIO, { fetch }),
    ).rejects.toThrow(/ASR refused: unknown ASR language "klingon"/);
    expect(calls).toEqual([]);
  });
});
