/**
 * dataset:export-jsonl handler wiring: registers the REAL ipc-handlers with a
 * fake ipcMain (electron mocked — no binary) and invokes the channel against a
 * tmp corpus fixture. Checks the glue only; the runner itself is covered in
 * dataset-export.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());

vi.mock("electron", async () => {
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const noop = () => {};
  return {
    app: {
      getPath: () => join(tmpdir(), "voicecast-export-ipc-test", "userData"),
      getVersion: () => "0.0.0-test",
    },
    ipcMain: {
      handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn),
      on: noop,
    },
    BrowserWindow: class {},
    clipboard: { writeText: noop },
    shell: { showItemInFolder: noop, openPath: async () => "" },
    screen: {},
    desktopCapturer: {},
    globalShortcut: { register: () => true, unregister: noop },
    utilityProcess: {},
    nativeImage: {},
    dialog: {},
  };
});

import { IPC, type DatasetExportResult } from "../src/shared/ipc";
import { registerIpc } from "../src/main/ipc-handlers";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "voicecast-export-ipc-"));
const ROOT = path.join(TMP, "datasets");

beforeAll(() => {
  const dir = path.join(ROOT, "transcriptions", "2026-09-18");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "010000-aaaaaaaa.json"),
    JSON.stringify({
      id: "010000-aaaaaaaa",
      text: "vamos favar isso",
      validation: { corrected_text: "vamos fechar isso", ts: "2026-09-19T12:00:00", n_edits: 1, edits: [], labeled_by: "voicecast" },
    }),
  );
  fs.writeFileSync(path.join(dir, "010100-bbbbbbbb.json"), JSON.stringify({ id: "010100-bbbbbbbb", text: "cru" }));
  process.env.VOICECAST_DATASET_DIR = ROOT;
  registerIpc({} as never, { togglePanel: "Ctrl+F9", recordFullscreen: "Ctrl+Shift+F9" });
});

afterAll(() => {
  delete process.env.VOICECAST_DATASET_DIR;
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(path.join(os.tmpdir(), "voicecast-export-ipc-test"), { recursive: true, force: true });
});

const invoke = (req: unknown) =>
  handlers.get(IPC.exportDatasetJsonl)!({ sender: null }, req) as DatasetExportResult;

describe("dataset:export-jsonl handler", () => {
  it("is registered on the contract channel", () => {
    expect(handlers.has("dataset:export-jsonl")).toBe(true);
  });

  it("exports the corpus from VOICECAST_DATASET_DIR with the request's options", () => {
    const out = path.join(TMP, "out", "train.jsonl");
    const r = invoke({ outPath: out, labeledOnly: true });
    expect(r).toEqual({
      ok: true,
      root: path.resolve(ROOT),
      out,
      stats: expect.objectContaining({ items: 2, labeled: 1, exported: 1 }),
    });
    const [line] = fs.readFileSync(out, "utf8").trimEnd().split("\n");
    expect(JSON.parse(line)).toMatchObject({ id: "010000-aaaaaaaa", text: "vamos fechar isso", raw_text: "vamos favar isso" });
  });

  it("renderer input is untrusted: relative path / junk → { ok: false }", () => {
    expect(invoke({ outPath: "train.jsonl" })).toEqual({
      ok: false,
      kind: "invalid-request",
      error: "outPath must be absolute: train.jsonl",
    });
    expect(invoke(undefined)).toEqual({ ok: false, kind: "invalid-request", error: "invalid export request" });
  });
});
