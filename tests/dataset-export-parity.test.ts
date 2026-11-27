/**
 * Parity: for every id in a duplicate-heavy fixture corpus, the export picks
 * the SAME copy the app does — checked against the REAL getDatasetItem in
 * src/main/dataset.ts, not a re-implementation of its rule. Electron/logging
 * are mocked only because dataset.ts imports them; the export itself stays
 * electron-free (see the guard in dataset-export.test.ts).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("electron", () => ({ app: { getPath: () => "/nonexistent-voicecast-test" } }));
vi.mock("../src/main/logging", () => ({ logInfo: () => {}, logError: () => {} }));

import { getDatasetItem } from "../src/main/dataset";
import { collectDatasetExport } from "../src/main/dataset-export";
import type { ExportRecord } from "../src/shared/dataset-export";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "voicecast-export-parity-"));
const ROOT = path.join(TMP, "datasets");

function put(day: string, id: string, body: unknown): void {
  const dir = path.join(ROOT, "transcriptions", day);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), typeof body === "string" ? body : JSON.stringify(body));
}
const item = (id: string, day: string, text: string, corrected?: string) => ({
  id,
  ts: `${day}T10:00:00`,
  text,
  validation: corrected
    ? { corrected_text: corrected, ts: `${day}T11:00:00`, n_edits: 1, edits: [], labeled_by: "voicecast" }
    : null,
});

let byId: Map<string, ExportRecord>;

beforeAll(() => {
  // raw older vs corrected newer
  put("2026-09-18", "010000-aaaaaaaa", item("010000-aaaaaaaa", "2026-09-18", "vamos favar isso"));
  put("2026-09-19", "010000-aaaaaaaa", item("010000-aaaaaaaa", "2026-09-19", "vamos favar isso", "vamos fechar isso"));
  // corrected older vs raw newer
  put("2026-09-18", "020000-bbbbbbbb", item("020000-bbbbbbbb", "2026-09-18", "a b", "a c"));
  put("2026-09-19", "020000-bbbbbbbb", item("020000-bbbbbbbb", "2026-09-19", "a b d"));
  // three days, across a month boundary
  put("2026-09-30", "030000-cccccccc", item("030000-cccccccc", "2026-09-30", "setembro"));
  put("2026-10-01", "030000-cccccccc", item("030000-cccccccc", "2026-10-01", "outubro"));
  put("2026-09-01", "030000-cccccccc", item("030000-cccccccc", "2026-09-01", "início"));
  // newest copy unreadable
  put("2026-09-18", "040000-dddddddd", item("040000-dddddddd", "2026-09-18", "legível antigo"));
  put("2026-09-19", "040000-dddddddd", "{quebrado");
  // single copy
  put("2026-09-18", "050000-eeeeeeee", item("050000-eeeeeeee", "2026-09-18", "único"));
  const { records } = collectDatasetExport(ROOT);
  byId = new Map(records.map((r) => [r.id, r]));
  expect(byId.size).toBe(records.length); // one line per id
});

afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe("export winner === getDatasetItem's copy", () => {
  const ids = ["010000-aaaaaaaa", "020000-bbbbbbbb", "030000-cccccccc", "040000-dddddddd", "050000-eeeeeeee"];

  it.each(ids)("%s", (id) => {
    const app = getDatasetItem(id, ROOT);
    const rec = byId.get(id);
    if (app === null) {
      expect(rec).toBeUndefined(); // app can't open it → not exported (no stale fallback)
      return;
    }
    expect(rec).toBeDefined();
    expect(rec!.ts).toBe(app.ts); // same copy (ts is per-day in the fixture)
    expect(rec!.raw_text).toBe(app.text);
    expect(rec!.text).toBe(app.validation?.corrected_text ?? app.text);
  });

  it("sanity: the fixture actually exercises both outcomes", () => {
    expect(getDatasetItem("040000-dddddddd", ROOT)).toBeNull();
    expect(byId.get("010000-aaaaaaaa")?.text).toBe("vamos fechar isso");
    expect(byId.get("030000-cccccccc")?.raw_text).toBe("outubro");
  });
});
