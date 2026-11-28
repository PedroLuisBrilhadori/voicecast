/**
 * ASR setup diagnostic: the PURE report (src/shared/asr-check.ts), the thin
 * runner with injected I/O (src/main/asr-check.ts), and the real bundled CLI
 * run under plain node (proves: no electron in it). No network, no GUI.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { runAsrCheck, type CheckIo } from "../src/main/asr-check";
import {
  buildAsrCheckReport,
  defaultAppDataDir,
  exitCodeForCheck,
  formatAsrCheckReport,
  interpretSettingsText,
  parseCheckArgs,
  parseFfmpegDuration,
  planAudio,
  settingsTypeWarnings,
  wavDurationFromHead,
} from "../src/shared/asr-check";
import { resolveAsrProvider } from "../src/shared/asr-provider";

const KEY = "sk-SECRET-check-123";
const OPENAI_SETTINGS = {
  asrProvider: "external",
  asrApi: "openai",
  asrUrls: ["oa|https://api.openai.com/v1"],
  asrApiKey: KEY,
  asrLanguage: "pt",
};

/** Canonical 16 kHz mono wav header for `seconds` (data not needed: header-only reads). */
function wavHeader(seconds: number): { head: Uint8Array; size: number } {
  const data = seconds * 32000;
  const b = Buffer.alloc(44);
  b.write("RIFF", 0); b.writeUInt32LE(36 + data, 4); b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(data, 40);
  return { head: new Uint8Array(b), size: 44 + data };
}

describe("parseCheckArgs", () => {
  it("positional file, flags, numbers", () => {
    expect(parseCheckArgs(["--", "a.mp4", "--json", "--duration", "90", "--price-per-min", "0.004"])).toEqual({
      file: "a.mp4", json: true, durationS: 90, pricePerMinUsd: 0.004, help: false,
    });
    expect(parseCheckArgs(["--file", "x.wav", "--settings-dir", "cfg"])).toMatchObject({ file: "x.wav", settingsDir: "cfg" });
    expect(parseCheckArgs([])).toEqual({ json: false, help: false });
  });
  it("usage errors", () => {
    expect(parseCheckArgs(["--bogus"])).toEqual({ usageError: "unknown argument: --bogus" });
    expect(parseCheckArgs(["--duration"])).toEqual({ usageError: "--duration needs a value" });
    expect(parseCheckArgs(["--duration", "--json"])).toEqual({ usageError: "--duration needs a value" });
    expect(parseCheckArgs(["--duration", "0"])).toMatchObject({ usageError: expect.stringMatching(/positive/) });
    expect(parseCheckArgs(["--price-per-min", "-1"])).toMatchObject({ usageError: expect.stringMatching(/non-negative/) });
    expect(parseCheckArgs(["a", "b"])).toEqual({ usageError: "unexpected extra argument: b" });
  });
});

describe("defaultAppDataDir (electron userData/../voicecast, without electron)", () => {
  it("linux: XDG_CONFIG_HOME or ~/.config", () => {
    expect(defaultAppDataDir({}, "linux", "/home/u")).toBe("/home/u/.config/voicecast");
    expect(defaultAppDataDir({ XDG_CONFIG_HOME: "/x" }, "linux", "/home/u")).toBe("/x/voicecast");
  });
  it("windows: %APPDATA%; mac: Application Support", () => {
    expect(defaultAppDataDir({ APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "win32", "C:\\Users\\u")).toBe(
      "C:\\Users\\u\\AppData\\Roaming\\voicecast",
    );
    expect(defaultAppDataDir({}, "darwin", "/Users/u")).toBe("/Users/u/Library/Application Support/voicecast");
  });
});

describe("settings file interpretation", () => {
  it("missing / found / non-object", () => {
    expect(interpretSettingsText(null)).toEqual({ status: "missing" });
    expect(interpretSettingsText('{"asrHost":false}')).toEqual({ status: "found", settings: { asrHost: false } });
    expect(interpretSettingsText("[1]")).toEqual({ status: "invalid", problem: "not a JSON object" });
  });
  it("invalid JSON: position from us, NEVER the engine's snippet (it can quote the key)", () => {
    const a = interpretSettingsText(`{"asrApiKey": ${KEY}, "x": 1}`);
    const b = interpretSettingsText(`{"asrProvider": "external",\n "asrApiKey": "${KEY}" "x": 1}`);
    expect(a).toEqual({ status: "invalid", problem: "not valid JSON" });
    expect(b).toEqual({ status: "invalid", problem: "not valid JSON (line 2, column 37)" });
    expect(JSON.stringify([a, b])).not.toContain("SECRET");
  });
  it("wrong-typed known keys are reported (they're silently ignored by the resolver) — key value never echoed", () => {
    const w = settingsTypeWarnings({ asrHost: "no", asrUrls: "https://x", asrModel: 3, asrApiKey: [KEY], unrelated: 1 });
    expect(w).toEqual([
      'settings asrHost should be a boolean — ignored (got "no")',
      "settings asrModel should be a string — ignored (got 3)",
      "settings asrApiKey should be a string — ignored (got an array)",
      'settings asrUrls should be an array of strings — ignored (got "https://x")',
    ]);
    expect(settingsTypeWarnings({ ...OPENAI_SETTINGS, asrHost: true })).toEqual([]);
  });
});

describe("durations", () => {
  it("wav duration from the header alone (+ total size)", () => {
    const { head, size } = wavHeader(2832);
    expect(wavDurationFromHead(head, size)).toBe(2832);
    expect(wavDurationFromHead(new TextEncoder().encode("ftypisom...."), 10_000)).toBeNull();
  });
  it("ffmpeg -i stderr", () => {
    expect(parseFfmpegDuration("Input #0, mov,mp4\n  Duration: 00:47:12.34, start: 0.000000, bitrate: 98 kb/s")).toBe(2832.34);
    expect(parseFfmpegDuration("Duration: N/A, bitrate: N/A")).toBeNull();
    expect(parseFfmpegDuration("not media")).toBeNull();
  });
});

describe("planAudio — uploads and cost", () => {
  const openai = resolveAsrProvider(OPENAI_SETTINGS, {});

  it("47 min on OpenAI: 4 chunks ≤ 24 MB, overlap billed, whisper-1 list price", () => {
    const p = planAudio(openai, 2832);
    expect(p.uploadBytes).toBe(78 + 2832 * 32000); // the extracted 16 kHz wav, not the input file
    expect(p.chunks).toHaveLength(4);
    for (const c of p.chunks) expect(c.bytes).toBeLessThanOrEqual(24_000_000);
    expect(p.billedSeconds).toBe(2852); // 2832 + 3 overlaps × 6 s (+ per-request rounding)
    expect(p.costUsd).toBeCloseTo((2852 / 60) * 0.006, 4);
    expect(p.costBasis).toMatch(/whisper-1 list price \$0\.006\/min as of 2025-03 — verify/);
  });

  it("short file: 1 upload, not chunked", () => {
    const p = planAudio(openai, 95);
    expect(p.chunks).toEqual([{ index: 0, startS: 0, endS: 95, bytes: 78 + 95 * 32000 }]);
    expect(p.billedSeconds).toBe(95);
  });

  it("local: whole file, $0", () => {
    const p = planAudio(resolveAsrProvider({}, {}), 7200);
    expect(p.chunks).toHaveLength(1);
    expect(p.costUsd).toBe(0);
    expect(p.costBasis).toMatch(/local model/);
  });

  it("model-specific price; unknown model or non-OpenAI host → unknown unless --price-per-min", () => {
    expect(planAudio(resolveAsrProvider({ ...OPENAI_SETTINGS, asrModel: "gpt-4o-mini-transcribe" }, {}), 600).costUsd).toBeCloseTo(0.03, 6);
    const unknownModel = planAudio(resolveAsrProvider({ ...OPENAI_SETTINGS, asrModel: "whisper-9" }, {}), 600);
    expect(unknownModel).toMatchObject({ costUsd: null, costBasis: expect.stringMatching(/no list price known for model "whisper-9"/) });
    const groq = resolveAsrProvider({ ...OPENAI_SETTINGS, asrUrls: ["https://api.groq.com/openai/v1"] }, {});
    expect(planAudio(groq, 600)).toMatchObject({ costUsd: null, costBasis: expect.stringMatching(/api\.groq\.com.*--price-per-min/) });
    expect(planAudio(groq, 600, { pricePerMinUsd: 0.002 }).costUsd).toBeCloseTo(0.02, 6);
  });
});

describe("buildAsrCheckReport — hard errors vs warnings", () => {
  const base = {
    env: {},
    settingsPath: "/cfg/settings.json",
    settingsRead: { status: "missing" as const },
    backend: { dir: "/data/voicecast/asr-backend", installed: true },
  };

  it("defaults: local, hosted, OK, exit 0", () => {
    const r = buildAsrCheckReport(base);
    expect(r).toMatchObject({ ok: true, errors: [], warnings: [], provider: "local", api: "voicecast", model: "large-v3-turbo" });
    expect(r.hosting).toMatchObject({ local: true, summary: "yes — spawns the local service on :8701 (model large-v3-turbo)" });
    expect(exitCodeForCheck(r)).toBe(0);
  });

  it("refused config → hard error, exit 1 (audio not planned)", () => {
    const r = buildAsrCheckReport({
      ...base,
      settingsRead: { status: "found", settings: { asrProvider: "external", asrApiKey: KEY } },
      audio: { path: "/a.mp4", durationS: 60 },
    });
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/^config refused: ASR provider is external but no URL/);
    expect(r.audio).toEqual({ path: "/a.mp4", durationS: 60, error: "not planned: the config is refused" });
    expect(exitCodeForCheck(r)).toBe(1);
  });

  it("invalid settings.json → hard error (the app would silently drop the whole file)", () => {
    const r = buildAsrCheckReport({ ...base, settingsRead: { status: "invalid", problem: "not valid JSON (line 1, column 9)" } });
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/ignores the WHOLE file and runs on defaults/);
    expect(r.provider).toBe("local"); // …and reports what the app WILL do
  });

  it("audio without a duration → hard error", () => {
    const r = buildAsrCheckReport({ ...base, audio: { path: "/x.bin", durationS: null, error: "couldn't determine the duration" } });
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual(["audio /x.bin: couldn't determine the duration"]);
  });

  it("warnings only → still OK, exit 0: no key, backend missing, wrong types, env override", () => {
    const r = buildAsrCheckReport({
      ...base,
      env: { VOICECAST_ASR_URLS: "box|http://10.0.0.5:8701" },
      settingsRead: { status: "found", settings: { asrProvider: "local", asrHost: "no" } },
    });
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([
      'settings asrHost should be a boolean — ignored (got "no")',
      'settings asrProvider="local" overridden by env (VOICECAST_ASR_URLS)',
      "external ASR without a key (VOICECAST_ASR_KEY / settings asrApiKey) — requests go unauthenticated",
    ]);
    const local = buildAsrCheckReport({ ...base, backend: { dir: "/d/asr-backend", installed: false } });
    expect(local.ok).toBe(true);
    expect(local.warnings[0]).toMatch(/^local backend not installed at \/d\/asr-backend — hosting will fail/);
  });

  it("hosting summaries: external, env kill-switch (warning), settings switch (note)", () => {
    expect(buildAsrCheckReport({ ...base, settingsRead: { status: "found", settings: OPENAI_SETTINGS } }).hosting.summary).toBe(
      "no — external provider: nothing is spawned",
    );
    const envOff = buildAsrCheckReport({ ...base, env: { VOICECAST_ASR_HOST: "0" } });
    expect(envOff.hosting.summary).toBe("no — VOICECAST_ASR_HOST=0");
    expect(envOff.warnings[0]).toMatch(/nothing is hosted/);
    const settingsOff = buildAsrCheckReport({ ...base, settingsRead: { status: "found", settings: { asrHost: false } } });
    expect(settingsOff.hosting.summary).toMatch(/switched off in settings.*F9/);
    expect(settingsOff.warnings).toEqual([]);
  });

  it("text report: sources, endpoints, chunks, cost — and never the key", () => {
    const r = buildAsrCheckReport({
      ...base,
      backend: null,
      settingsRead: { status: "found", settings: OPENAI_SETTINGS },
      audio: { path: "/rec/session.mp4", durationS: 2832 },
    });
    const txt = formatAsrCheckReport(r);
    expect(txt).toContain("  provider   external (settings)");
    expect(txt).toContain("  api        openai (settings)");
    expect(txt).toContain("                transcribe https://api.openai.com/v1/audio/transcriptions");
    expect(txt).toContain("  model      whisper-1 (default)");
    expect(txt).toContain("  language   pt (settings)");
    expect(txt).toContain("  key        yes");
    expect(txt).toContain("  hosting    no — external provider: nothing is spawned");
    expect(txt).toContain("  duration   0:47:12 (2832.0 s) → 16 kHz mono wav ≈ 90.6 MB");
    expect(txt).toContain("  uploads    4 chunks of ~11.9 min, 6 s overlap");
    expect(txt).toContain("             4. 0:35:20–0:47:12  22.8 MB");
    expect(txt).toMatch(/ {2}cost {7}≈ \$0\.29 for 2852 s billed \(overlap billed twice\)/);
    expect(txt.trimEnd().endsWith("result: OK")).toBe(true);
    expect(txt + JSON.stringify(r)).not.toContain("SECRET");
  });
});

// ── runner with injected I/O ─────────────────────────────────────────

function fakeIo(files: Record<string, string | { wavSeconds: number } | { media: number | null }>) {
  const out: string[] = [];
  const err: string[] = [];
  const probed: string[] = [];
  const io: CheckIo = {
    readText: (p) => {
      const f = files[p];
      return typeof f === "string" ? f : null;
    },
    exists: (p) => p in files,
    readHead: (p) => {
      const f = files[p];
      return f && typeof f === "object" && "wavSeconds" in f ? wavHeader(f.wavSeconds) : { head: new Uint8Array([0, 1, 2]), size: 3 };
    },
    probeDuration: async (p) => {
      probed.push(p);
      const f = files[p];
      return f && typeof f === "object" && "media" in f ? f.media : null;
    },
    out: (s) => void out.push(s),
    err: (s) => void err.push(s),
  };
  return { io, out, err, probed };
}

const ctx = (env: Record<string, string> = {}) => ({
  env: { LOCALAPPDATA: "/local", ...env },
  platform: "linux",
  home: "/home/u",
  cwd: "/work",
});
const BACKEND = { "/local/voicecast/asr-backend/.venv/bin/python": "", "/local/voicecast/asr-backend/src/voice": "" };

describe("runAsrCheck (thin runner, fake I/O)", () => {
  it("reads settings from the app's data dir by default; exit 0 with a wav planned from its header (no ffmpeg)", async () => {
    const f = fakeIo({ "/home/u/.config/voicecast/settings.json": JSON.stringify(OPENAI_SETTINGS), "/work/rec.wav": { wavSeconds: 2832 } });
    expect(await runAsrCheck(["rec.wav"], ctx(), f.io)).toBe(0);
    expect(f.probed).toEqual([]);
    expect(f.out[0]).toContain("uploads    4 chunks");
    expect(f.out[0]).not.toContain("SECRET");
  });

  it("non-wav → ffmpeg probe; --duration skips it; probe failure → exit 1", async () => {
    const files = { "/work/a.mp4": { media: 95 }, "/work/b.mkv": { media: null } };
    const a = fakeIo(files);
    expect(await runAsrCheck(["a.mp4"], ctx(), a.io)).toBe(0);
    expect(a.probed).toEqual(["/work/a.mp4"]);
    const b = fakeIo(files);
    expect(await runAsrCheck(["b.mkv", "--duration", "60"], ctx(), b.io)).toBe(0);
    expect(b.probed).toEqual([]);
    const c = fakeIo(files);
    expect(await runAsrCheck(["b.mkv"], ctx(), c.io)).toBe(1);
    expect(c.out[0]).toMatch(/couldn't determine the duration .* pass --duration SECONDS/);
  });

  it("exit codes: refused 1, corrupt settings 1, warnings 0, usage 2, missing file 2", async () => {
    const run = async (files: Parameters<typeof fakeIo>[0], argv: string[], env?: Record<string, string>) => {
      const f = fakeIo({ ...BACKEND, ...files });
      return { code: await runAsrCheck(argv, ctx(env), f.io), ...f };
    };
    const S = "/home/u/.config/voicecast/settings.json";
    expect((await run({ [S]: JSON.stringify({ asrProvider: "external" }) }, [])).code).toBe(1);
    expect((await run({ [S]: "{ nope" }, [])).code).toBe(1);
    const warn = await run({ [S]: JSON.stringify({ asrProvider: "external", asrUrls: ["http://10.0.0.5:8701"] }) }, []);
    expect(warn.code).toBe(0);
    expect(warn.out[0]).toMatch(/warnings \(1\)[\s\S]*without a key[\s\S]*result: OK with 1 warning\(s\)/);
    const usage = await run({}, ["--nope"]);
    expect(usage.code).toBe(2);
    expect(usage.err[0]).toMatch(/^unknown argument: --nope\nusage: check:asr/);
    const missing = await run({}, ["ghost.wav"]);
    expect(missing.code).toBe(2);
    expect(missing.err[0]).toMatch(/^audio file not found: \/work\/ghost\.wav/);
  });

  it("--settings-dir (relative to cwd) and backend detection via the shared install paths", async () => {
    const f = fakeIo({ ...BACKEND, "/work/cfg/settings.json": "{}" });
    expect(await runAsrCheck(["--settings-dir", "cfg"], ctx(), f.io)).toBe(0);
    expect(f.out[0]).toContain("settings   /work/cfg/settings.json (found)");
    expect(f.out[0]).toContain("backend    /local/voicecast/asr-backend (installed)");
  });

  it("app flag path: the app's real settingsDir wins over the derived default", async () => {
    const f = fakeIo({ "/real/appdata/settings.json": JSON.stringify({ asrLanguage: "en" }) });
    await runAsrCheck([], { ...ctx(), settingsDir: "/real/appdata" }, f.io);
    expect(f.out[0]).toContain("language   en (settings)");
  });

  it("--json: the report object, key never included", async () => {
    const f = fakeIo({ "/home/u/.config/voicecast/settings.json": JSON.stringify(OPENAI_SETTINGS) });
    expect(await runAsrCheck(["--json"], ctx({ VOICECAST_ASR_KEY: KEY }), f.io)).toBe(0);
    const r = JSON.parse(f.out[0]!);
    expect(r).toMatchObject({ ok: true, provider: "external", api: "openai", hasKey: true, language: "pt" });
    expect(f.out[0]).not.toContain("SECRET");
  });

  it("--help → usage on stdout, exit 0", async () => {
    const f = fakeIo({});
    expect(await runAsrCheck(["--help"], ctx(), f.io)).toBe(0);
    expect(f.out[0]).toMatch(/^usage: check:asr/);
  });
});

// ── the real bundle, under plain node ────────────────────────────────

describe("check:asr bundle", { timeout: 30_000 }, () => {
  it("bundles without electron and runs under plain node: real settings file, real wav header", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vc-check-asr-"));
    try {
      const outfile = path.join(tmp, "asr-check-cli.cjs");
      const res = await build({
        entryPoints: [path.join(__dirname, "..", "src/main/asr-check-cli.ts")],
        bundle: true, platform: "node", format: "cjs", outfile, metafile: true, logLevel: "silent",
      });
      expect(Object.keys(res.metafile!.inputs).some((f) => f.includes("electron"))).toBe(false);

      fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify(OPENAI_SETTINGS));
      const { head } = wavHeader(2832);
      const wav = path.join(tmp, "rec.wav");
      fs.writeFileSync(wav, head); // header-only file: the data size is declared but absent…
      fs.truncateSync(wav, 44 + 2832 * 32000); // …so make it the real (sparse) size
      const env = { PATH: process.env.PATH ?? "", HOME: tmp };
      const out = execFileSync(process.execPath, [outfile, wav, "--settings-dir", tmp], { env, encoding: "utf8" });
      expect(out).toContain("uploads    4 chunks");
      expect(out).toContain("result: OK");
      expect(out).not.toContain("SECRET");

      fs.writeFileSync(path.join(tmp, "settings.json"), JSON.stringify({ asrProvider: "external" }));
      let code = 0;
      try {
        execFileSync(process.execPath, [outfile, "--settings-dir", tmp], { env, encoding: "utf8" });
      } catch (e) {
        code = (e as { status: number }).status;
      }
      expect(code).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
