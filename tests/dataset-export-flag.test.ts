/**
 * `voicecast --export-dataset=OUT.jsonl`: imports the REAL main entry
 * (src/main/index.ts) with electron mocked and the flag in argv. Asserts the
 * export runs and the process exits WITHOUT booting the app: no single-instance
 * lock (a running tray instance would swallow it), no whenReady (no window /
 * ASR host / shortcuts / F9).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const app = vi.hoisted(() => ({
  exit: vi.fn(),
  quit: vi.fn(),
  requestSingleInstanceLock: vi.fn(() => true),
  whenReady: vi.fn(() => new Promise<void>(() => {})),
  on: vi.fn(),
  getPath: () => "/nonexistent-voicecast-test",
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

// logging mocked: initLogging would wrap console.* and open main.log under
// app.getPath (async stream) — unrelated to what's tested here
vi.mock("../src/main/logging", () => ({ initLogging: () => {}, logInfo: () => {}, logError: () => {} }));

let TMP: string;
let ROOT: string;
let logSpy: MockInstance<typeof console.log>;
const argv0 = process.argv;

beforeEach(() => {
  vi.resetModules();
  for (const fn of [app.exit, app.quit, app.requestSingleInstanceLock, app.whenReady, app.on]) fn.mockClear();
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), "voicecast-export-flag-"));
  ROOT = path.join(TMP, "datasets");
  const dir = path.join(ROOT, "transcriptions", "2026-09-18");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "010000-aaaaaaaa.json"),
    JSON.stringify({
      id: "010000-aaaaaaaa",
      text: "tudo certo",
      validation: { corrected_text: "tudo certo", ts: "2026-09-19T12:00:00", n_edits: 0, edits: [], labeled_by: "voicecast" },
    }),
  );
  process.env.VOICECAST_DATASET_DIR = ROOT;
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  process.argv = argv0;
  delete process.env.VOICECAST_DATASET_DIR;
  vi.restoreAllMocks();
  fs.rmSync(TMP, { recursive: true, force: true });
});

async function boot(...args: string[]): Promise<void> {
  process.argv = ["/opt/voicecast/voicecast", ...args];
  await import("../src/main/index");
}

// The first boot() transforms the whole main-process graph (cold: ~0.6s idle,
// measured 4.3s on a loaded 4-core box — right at vitest's 5s default). Later
// boots hit the transform cache. Generous budget so CI load can't flake it.
describe("voicecast --export-dataset=", { timeout: 30_000 }, () => {
  it("exports and exits 0 — no lock, no whenReady", async () => {
    const out = path.join(TMP, "train.jsonl");
    await boot(`--export-dataset=${out}`, "--labeled-only", "--no-confirmed-label");
    expect(app.exit).toHaveBeenCalledWith(0);
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(app.whenReady).not.toHaveBeenCalled();
    // --no-confirmed-label + --labeled-only: the only item is a zero-change review
    expect(fs.readFileSync(out, "utf8")).toBe("");
    const printed = JSON.parse(logSpy.mock.calls.at(-1)![0] as string);
    expect(printed).toMatchObject({ ok: true, out, stats: { items: 1, confirmed: 1, exported: 0 } });
  });

  it("invalid OUT → exit 2 (invalid request), still without booting the app", async () => {
    await boot("--export-dataset=train.csv");
    expect(app.exit).toHaveBeenCalledWith(2);
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(app.whenReady).not.toHaveBeenCalled();
  });

  it("malformed --since → exit 2 (usage), nothing written, app not booted", async () => {
    const out = path.join(TMP, "train.jsonl");
    await boot(`--export-dataset=${out}`, "--since", "2026-13-01");
    expect(app.exit).toHaveBeenCalledWith(2);
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(app.whenReady).not.toHaveBeenCalled();
    expect(fs.existsSync(out)).toBe(false);
    const printed = JSON.parse(logSpy.mock.calls.at(-1)![0] as string);
    expect(printed).toMatchObject({ ok: false, kind: "invalid-request", error: expect.stringMatching(/^since/) });
  });

  it("valid window → exit 0 and the window is applied", async () => {
    const out = path.join(TMP, "train.jsonl");
    await boot(`--export-dataset=${out}`, "--since=2026-09-19");
    expect(app.exit).toHaveBeenCalledWith(0);
    const printed = JSON.parse(logSpy.mock.calls.at(-1)![0] as string);
    expect(printed).toMatchObject({ ok: true, stats: { items: 0, outOfWindow: 1, exported: 0 } });
  });

  it("control: without the flag the normal boot path takes the lock", async () => {
    await boot("--some-other-flag");
    expect(app.requestSingleInstanceLock).toHaveBeenCalled();
    expect(app.whenReady).toHaveBeenCalled();
    expect(app.exit).not.toHaveBeenCalled();
  });
});
