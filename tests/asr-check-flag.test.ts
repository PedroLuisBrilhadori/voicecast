/**
 * `voicecast --check-asr[=FILE] [--json]`: imports the REAL main entry with
 * electron mocked. Asserts the report uses the app's REAL settings dir
 * (appDataDir), exits with the check's code, and never boots the app (no
 * single-instance lock, no whenReady → no window / ASR host / network).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const h = vi.hoisted(() => ({ userData: "" }));
const app = vi.hoisted(() => ({
  exit: vi.fn(),
  quit: vi.fn(),
  requestSingleInstanceLock: vi.fn(() => true),
  whenReady: vi.fn(() => new Promise<void>(() => {})),
  on: vi.fn(),
  getPath: () => h.userData,
  getVersion: () => "0.0.0-test",
}));

vi.mock("electron", async () => {
  const noop = () => {};
  return {
    app,
    ipcMain: { handle: noop, on: noop },
    BrowserWindow: class {},
    clipboard: { writeText: noop },
    shell: {},
    screen: {},
    desktopCapturer: {},
    globalShortcut: { register: () => true, unregister: noop, unregisterAll: noop },
    // voicecast:// scheme registration (top-level in index.ts — not a boot)
    protocol: { registerSchemesAsPrivileged: noop, handle: noop },
    utilityProcess: {},
    nativeImage: {},
    dialog: {},
  };
});
vi.mock("../src/main/logging", () => ({ initLogging: () => {}, logInfo: () => {}, logError: () => {} }));

let TMP: string;
let APPDATA: string;
let logSpy: MockInstance<typeof console.log>;
const argv0 = process.argv;
const ENV_KEYS = ["VOICECAST_ASR_URLS", "VOICE_ASR_URLS", "VOICECAST_ASR_PROVIDER", "VOICECAST_ASR_API", "VOICECAST_ASR_KEY", "VOICECAST_ASR_LANGUAGE"];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  vi.resetModules();
  for (const fn of [app.exit, app.quit, app.requestSingleInstanceLock, app.whenReady, app.on]) fn.mockClear();
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), "voicecast-check-flag-"));
  h.userData = path.join(TMP, "userData");
  APPDATA = path.join(TMP, "voicecast"); // appDataDir() = userData/../voicecast
  fs.mkdirSync(APPDATA, { recursive: true });
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  process.argv = argv0;
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
  fs.rmSync(TMP, { recursive: true, force: true });
});

async function boot(...args: string[]): Promise<void> {
  process.argv = ["/opt/voicecast/voicecast", ...args];
  await import("../src/main/index");
  await vi.waitFor(() => expect(app.exit).toHaveBeenCalled(), { timeout: 10_000 });
}
const printed = () => String(logSpy.mock.calls.at(-1)![0]);

describe("voicecast --check-asr", { timeout: 30_000 }, () => {
  it("reports from the app's real settings dir and exits 0 — no lock, no whenReady", async () => {
    fs.writeFileSync(
      path.join(APPDATA, "settings.json"),
      JSON.stringify({ asrProvider: "external", asrApi: "openai", asrUrls: ["https://api.openai.com/v1"], asrApiKey: "sk-SECRET-flag" }),
    );
    await boot("--check-asr");
    expect(app.exit).toHaveBeenCalledWith(0);
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(app.whenReady).not.toHaveBeenCalled();
    expect(printed()).toContain(`settings   ${path.join(APPDATA, "settings.json")} (found)`);
    expect(printed()).toContain("api        openai (settings)");
    expect(printed()).not.toContain("SECRET");
  });

  it("--check-asr=FILE --json: plans the file; refused config → exit 1, still without booting", async () => {
    fs.writeFileSync(path.join(APPDATA, "settings.json"), JSON.stringify({ asrProvider: "external" }));
    const wav = path.join(TMP, "a.wav");
    const b = Buffer.alloc(44 + 32000);
    b.write("RIFF", 0); b.writeUInt32LE(b.length - 8, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28);
    b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(32000, 40);
    fs.writeFileSync(wav, b);
    await boot(`--check-asr=${wav}`, "--json");
    expect(app.exit).toHaveBeenCalledWith(1);
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(app.whenReady).not.toHaveBeenCalled();
    const r = JSON.parse(printed());
    expect(r).toMatchObject({ ok: false, provider: "external", audio: { path: wav, durationS: 1 } });
    expect(r.errors[0]).toMatch(/^config refused/);
  });
});
