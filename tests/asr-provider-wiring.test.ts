/**
 * Wiring: src/main/asr.ts (client) and src/main/asr-host.ts (supervisor) both
 * obey src/shared/asr-provider.ts. Electron is mocked (same pattern as
 * tests/dataset.test.ts), settings.json lives in tmp, fetch is stubbed and
 * spawn is faked — no network, no python, no real processes.
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ROOT = path.join(os.tmpdir(), "voicecast-asr-wiring-test");

vi.mock("electron", async () => {
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return {
    app: { getPath: () => join(tmpdir(), "voicecast-asr-wiring-test", "userData") },
  };
});

// telemetry: the bridge is "up" and records what withSpan posts; a fake meter is
// attached to the real lazy core (setProcessMeter) — no worker, no OTLP, no network
const tele = vi.hoisted(() => ({ posts: [] as Record<string, unknown>[], points: [] as { name: string; n: number; attrs: Record<string, unknown> }[] }));
vi.mock("../src/shared/telemetry-bridge", () => ({
  createTelemetryBridge: () => ({
    init: async () => {},
    stop: async () => {},
    meter: { createCounter: () => ({ add: () => {} }), createHistogram: () => ({ record: () => {} }) },
    post: (m: Record<string, unknown>) => void tele.posts.push(m),
    isUp: () => true,
  }),
}));

// fake child processes: spawn records argv/env; kill() is observable
class FakeChild extends EventEmitter {
  pid = 4242;
  kill = vi.fn(() => true);
}
const spawned: { args: string[]; env: NodeJS.ProcessEnv; child: FakeChild }[] = [];
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: vi.fn((_cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
      const child = new FakeChild();
      spawned.push({ args, env: opts.env, child });
      return child;
    }),
  };
});

import { asrHealth, asrModelStatus, transcribeBuffer } from "../src/main/asr";
import { asrHostStatus, ensureAsrHost, setAsrHostEnabled, stopAsrHost } from "../src/main/asr-host";
import { writeSettings } from "../src/shared/settings";
import { setProcessMeter } from "../src/main/telemetry";

setProcessMeter({
  createCounter: (name) => ({ add: (n, attrs) => void tele.points.push({ name, n, attrs: attrs ?? {} }) }),
  createHistogram: (name) => ({ record: (n, attrs) => void tele.points.push({ name, n, attrs: attrs ?? {} }) }),
});

const APP_DATA = path.join(ROOT, "voicecast"); // = appDataDir() under the mocked userData
const KEY = "sk-wiring-SECRET";
const ASR_ENV = [
  "VOICECAST_ASR_PROVIDER",
  "VOICECAST_ASR_URLS",
  "VOICE_ASR_URLS",
  "VOICECAST_ASR_KEY",
  "VOICECAST_ASR_MODEL",
  "VOICE_ASR_MODEL",
  "VOICECAST_ASR_PORT",
  "VOICECAST_ASR_HOST",
  "VOICECAST_ASR_LANGUAGE",
  "VOICE_ASR_LANGUAGE",
  "LOCALAPPDATA",
];
const savedEnv: Record<string, string | undefined> = {};

type Call = { url: string; headers: Record<string, string> };
let calls: Call[] = [];
let healthUp = false;
let logs: string[] = [];

beforeEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  for (const k of ASR_ENV) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  // a fake installed backend, so asr-host is allowed to spawn
  process.env.LOCALAPPDATA = path.join(ROOT, "localappdata");
  const backend = path.join(ROOT, "localappdata", "voicecast", "asr-backend");
  const py = path.join(backend, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  fs.mkdirSync(path.dirname(py), { recursive: true });
  fs.writeFileSync(py, "");
  fs.mkdirSync(path.join(backend, "src", "voice"), { recursive: true });

  spawned.length = 0;
  tele.posts.length = 0;
  tele.points.length = 0;
  calls = [];
  healthUp = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
      if (String(url).endsWith("/health")) {
        if (!healthUp) throw new Error("ECONNREFUSED");
        return new Response("{}", { status: 200 });
      }
      return Response.json({ text: "olá", language: "pt", words: [], segments: [], model: "m" });
    }),
  );
  logs = [];
  const capture = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
});

afterEach(() => {
  stopAsrHost();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const k of ASR_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("asr.ts + asr-host.ts read the resolved provider", () => {
  it("local: settings model + env port reach BOTH the spawned backend and the client", async () => {
    writeSettings(APP_DATA, { asrModel: "medium" });
    process.env.VOICECAST_ASR_PORT = "8799";

    await ensureAsrHost();
    expect(spawned).toHaveLength(1);
    expect(spawned[0].args).toEqual(["-m", "voice.asr_service", "--port", "8799"]);
    expect(spawned[0].env.VOICE_ASR_MODEL).toBe("medium");

    const t = await transcribeBuffer(Buffer.from("wav"), "a.wav");
    expect(t.text).toBe("olá");
    const post = calls.find((c) => c.url.includes("/v1/transcribe"))!;
    expect(post.url).toBe("http://127.0.0.1:8799/v1/transcribe?model=medium");
    expect(post.headers.Authorization).toBeUndefined();

    expect(asrHostStatus()).toMatchObject({
      provider: "local",
      model: "medium",
      modelSource: "settings",
      hosted: true,
      external: false,
      endpoints: [{ name: "local", url: "http://127.0.0.1:8799" }],
      error: null,
    });
  });

  it("external (settings): no spawn, bearer key on the wire, key never in status or logs", async () => {
    writeSettings(APP_DATA, {
      asrProvider: "external",
      asrUrls: ["primary|https://asr.example"],
      asrApiKey: KEY,
      asrModel: "large-v3",
    });

    await ensureAsrHost();
    expect(spawned).toHaveLength(0);

    await transcribeBuffer(Buffer.from("wav"), "a.wav");
    const post = calls.find((c) => c.url.includes("/v1/transcribe"))!;
    expect(post.url).toBe("https://asr.example/v1/transcribe?model=large-v3");
    expect(post.headers.Authorization).toBe(`Bearer ${KEY}`);

    const st = asrHostStatus();
    expect(st).toMatchObject({ provider: "external", providerSource: "settings", external: true, hasKey: true });
    expect(JSON.stringify(st)).not.toContain(KEY);
    expect(logs.join("\n")).not.toContain(KEY);
    expect(logs.join("\n")).toMatch(/provider external \(settings\) — external backend, not hosting/);
  });

  it("env wins: VOICECAST_ASR_URLS beats settings asrProvider=local (legacy: don't host)", async () => {
    writeSettings(APP_DATA, { asrProvider: "local" });
    process.env.VOICECAST_ASR_URLS = "lan|http://10.0.0.5:8701";

    await ensureAsrHost();
    expect(spawned).toHaveLength(0);
    healthUp = true;
    expect(await asrHealth()).toEqual({ ok: true, source: "lan" });
    expect(calls.map((c) => c.url)).toEqual(["http://10.0.0.5:8701/health"]);
    expect(asrHostStatus()).toMatchObject({ provider: "external", providerSource: "env" });
  });

  it("external with no URL: refused everywhere — no spawn, no fetch, no waiting", async () => {
    writeSettings(APP_DATA, { asrProvider: "external", asrApiKey: KEY });

    await ensureAsrHost();
    expect(spawned).toHaveLength(0);

    const t0 = Date.now();
    const h = await asrHealth({ waitMs: 30_000 });
    expect(Date.now() - t0).toBeLessThan(1_000); // didn't sit in the wait loop
    expect(h.ok).toBe(false);
    expect(h.error).toMatch(/no URL is configured/);
    await expect(transcribeBuffer(Buffer.from("wav"), "a.wav")).rejects.toThrow(/ASR refused: .*no fallback to local/);
    expect(calls).toEqual([]);
    expect(asrHostStatus()).toMatchObject({ provider: "external", endpoints: [], hosted: false });
    expect(asrHostStatus().error).toMatch(/no URL/);
  });

  it("openai api (settings): /v1/models health, multipart to /v1/audio/transcriptions, verbose_json mapped", async () => {
    writeSettings(APP_DATA, {
      asrProvider: "external",
      asrApi: "openai",
      asrUrls: ["oa|https://api.openai.example/v1"],
      asrApiKey: KEY,
    });
    const forms: FormData[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
        if (String(url).endsWith("/v1/models")) return Response.json({ data: [] });
        forms.push(init?.body as FormData);
        return Response.json({
          language: "portuguese",
          text: "Olá mundo.",
          segments: [{ start: 0, end: 1.2, text: " Olá mundo.", avg_logprob: -0.1 }],
          words: [{ word: "Olá", start: 0, end: 0.5 }, { word: "mundo", start: 0.5, end: 1.1 }],
        });
      }),
    );

    await ensureAsrHost();
    expect(spawned).toHaveLength(0);
    expect(await asrHealth()).toEqual({ ok: true, source: "oa" });
    expect(await asrModelStatus()).toBeNull(); // no such concept on openai — and no request made
    const t = await transcribeBuffer(Buffer.from("wav"), "d.wav");

    expect(calls.map((c) => c.url)).toEqual([
      "https://api.openai.example/v1/models",
      "https://api.openai.example/v1/audio/transcriptions",
    ]);
    expect(calls.every((c) => c.headers.Authorization === `Bearer ${KEY}`)).toBe(true);
    expect(forms[0].get("model")).toBe("whisper-1");
    expect(forms[0].get("response_format")).toBe("verbose_json");
    expect(t).toMatchObject({
      text: "Olá mundo.",
      language: "pt",
      words: [
        { w: "Olá", start: 0, end: 0.5, p: 0.905 },
        { w: "mundo", start: 0.5, end: 1.1, p: 0.905 },
      ],
      segments: [{ start: 0, end: 1.2, text: "Olá mundo.", avg_logprob: -0.1 }],
      model: "whisper-1",
      wordConfidence: "segment",
    });
    expect(asrHostStatus()).toMatchObject({ provider: "external", api: "openai", apiSource: "settings", model: "whisper-1" });
    expect(logs.join("\n")).not.toContain(KEY);
  });

  it("language: env beats settings and reaches the local request; unset sends nothing", async () => {
    await transcribeBuffer(Buffer.from("wav"), "a.wav");
    expect(calls.at(-1)!.url).toBe("http://127.0.0.1:8701/v1/transcribe"); // unset: as before
    expect(asrHostStatus()).toMatchObject({ language: null, languageSource: "default" });

    writeSettings(APP_DATA, { asrLanguage: "pt" });
    process.env.VOICECAST_ASR_LANGUAGE = "english";
    await transcribeBuffer(Buffer.from("wav"), "a.wav");
    expect(calls.at(-1)!.url).toBe("http://127.0.0.1:8701/v1/transcribe?language=en&initial_prompt=");
    expect(asrHostStatus()).toMatchObject({ language: "en", languageSource: "env" });
    expect(logs.join("\n")).toMatch(/language=en/);
  });

  it("openai + long audio: real 24 MB cap → 2 chunk uploads via asr.ts, stitched with absolute times", async () => {
    writeSettings(APP_DATA, { asrProvider: "external", asrApi: "openai", asrUrls: ["oa|https://oa.example"], asrApiKey: KEY });
    // 13 min of 16 kHz mono s16 wav ≈ 25 MB: over the cap, like a real long session
    const seconds = 780;
    const wav = Buffer.alloc(44 + seconds * 32000);
    wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write("data", 36); wav.writeUInt32LE(seconds * 32000, 40);

    const uploads: { name: string; size: number }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init!.body as FormData).get("file") as File;
        uploads.push({ name: file.name, size: file.size });
        const part = uploads.length;
        return Response.json({
          language: "portuguese",
          text: `parte ${part}`,
          segments: [{ start: 10, end: 11, text: `parte ${part}`, avg_logprob: -0.1 }],
          words: [{ word: "parte", start: 10, end: 10.5 }, { word: String(part), start: 10.5, end: 11 }],
        });
      }),
    );

    const t = await transcribeBuffer(wav, "session.wav");
    expect(uploads.map((u) => u.name)).toEqual(["session-part1of2.wav", "session-part2of2.wav"]);
    for (const u of uploads) expect(u.size).toBeLessThanOrEqual(24_000_000);
    // chunk 2 starts at (780 + 6) / 2 - 6 = 387 s → its words land at 397 s
    expect(t.words.map((w) => [w.w, w.start])).toEqual([["parte", 10], ["1", 10.5], ["parte", 397], ["2", 397.5]]);
    expect(t.text).toBe("parte 1 parte 2");
    expect(logs.join("\n")).toMatch(/over the 24\.0 MB cap → 2 chunks of ~393s, 6s overlap/);
    expect(asrHostStatus().maxUploadBytes).toBe(24_000_000);
  });

  it("retry wiring: asr.ts waits the server's Retry-After on its real timer, then retries (fake timers)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    process.env.VOICECAST_ASR_URLS = "lan|http://10.0.0.5:8701";
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        ++n === 1
          ? new Response("{}", { status: 503, headers: { "retry-after": "2" } })
          : Response.json({ text: "ok", language: "pt", words: [], segments: [] }),
      ),
    );
    const p = transcribeBuffer(Buffer.from("wav"), "a.wav");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(n).toBe(1); // still waiting: the delay is really applied
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toMatchObject({ text: "ok" });
    expect(n).toBe(2);
    expect(logs.join("\n")).toMatch(/HTTP 503, Retry-After 2\.0s from lan — retrying in 2\.0s \(attempt 2\/3\)/);
  });

  it("telemetry: asr.transcribe span (start + end attrs) and metrics via the real asr.ts/withSpan — no URL/key anywhere", async () => {
    writeSettings(APP_DATA, { asrProvider: "external", asrApi: "openai", asrUrls: ["https://oa.example/v1?token=QSECRET"], asrApiKey: KEY });
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        ++n === 1
          ? new Response("{}", { status: 503, headers: { "retry-after": "0" } })
          : Response.json({ text: "ok", language: "portuguese", segments: [], words: [] }),
      ),
    );
    await transcribeBuffer(Buffer.from("not-a-wav"), "a.wav");
    const start = tele.posts.find((m) => m.type === "span-start" && m.name === "asr.transcribe")!;
    const end = tele.posts.find((m) => m.type === "span-end" && m.id === start.id)!;
    expect(start.attrs).toMatchObject({ "asr.provider": "external", "asr.api": "openai", "asr.model": "whisper-1", "asr.has_key": true, "asr.audio_bytes": 9 });
    expect(end.attrs).toMatchObject({ "asr.outcome": "ok", "asr.error_kind": "none", "asr.attempts": 2, "asr.retries": 1, "asr.chunks": 1, "asr.endpoint.index": 1, "asr.endpoint.host": "oa.example" });
    expect(end.error).toBeUndefined();
    const total = tele.points.find((p) => p.name === "voicecast_asr_transcriptions_total")!;
    expect(total).toEqual({ name: "voicecast_asr_transcriptions_total", n: 1, attrs: { provider: "external", api: "openai", outcome: "ok", error_kind: "none", chunked: false } });
    expect(tele.points.find((p) => p.name === "voicecast_asr_retries_total")).toMatchObject({ n: 1, attrs: { reason: "server_error" } });

    // failure: the span records the error, the metric says why — still nothing secret
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: `bad key ${KEY}` } }), { status: 401 })));
    await expect(transcribeBuffer(Buffer.from("x"), "a.wav")).rejects.toThrow(/HTTP 401/);
    const end2 = tele.posts.filter((m) => m.type === "span-end").at(-1)!;
    expect(end2.attrs).toMatchObject({ "asr.outcome": "failed", "asr.error_kind": "auth" });
    expect(String(end2.error)).toMatch(/HTTP 401 from https:\/\/oa\.example\/v1 — key rejected/);
    expect(tele.points.filter((p) => p.name === "voicecast_asr_transcriptions_total").at(-1)!.attrs).toMatchObject({ outcome: "failed", error_kind: "auth" });

    const everything = JSON.stringify({ posts: tele.posts, points: tele.points });
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain("QSECRET");
    expect(JSON.stringify(tele.points)).not.toMatch(/https?:|oa\.example/);
  });

  it("switching the model off kills the child and its exit does NOT respawn it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
    await ensureAsrHost();
    expect(spawned).toHaveLength(1);

    await setAsrHostEnabled(false);
    expect(spawned[0].child.kill).toHaveBeenCalled();
    spawned[0].child.emit("exit", null); // the real child exits after kill()
    await vi.advanceTimersByTimeAsync(120_000);
    expect(spawned).toHaveLength(1);
  });
});
