/**
 * Corpus → training JSONL export, against a FIXTURE corpus in tmp — never the
 * user's real corpus. Runs with no app, no database, no ASR backend:
 *
 *   pnpm run verify:dataset-export
 *
 * Validation blocks are built with the app's own buildValidation so the
 * fixtures match what CorpusView / saveCorrection actually write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Purity guard: the export must never pull in electron (directly or via
// dataset.ts → logging.ts). If anything imports it, the suite fails loudly.
vi.mock("electron", () => {
  throw new Error("dataset export must not import electron");
});

import { buildValidation, type CorrectionEdit } from "../src/shared/corrections";
import {
  classifyLabel,
  dayWindowError,
  inDayWindow,
  isCorpusDay,
  newestPerId,
  toExportRecord,
  toJsonl,
  type ExportRecord,
} from "../src/shared/dataset-export";
import {
  collectDatasetExport,
  exitCodeFor,
  exportRequestFromArgv,
  runDatasetExport,
  runExportCli,
  writeDatasetExport,
} from "../src/main/dataset-export";

let TMP: string;
let ROOT: string;
const NOW = new Date(2026, 8, 19, 12, 30, 0);

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), "voicecast-export-test-"));
  ROOT = path.join(TMP, "datasets");
});

afterEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

interface ItemOpts {
  validation?: unknown;
  words?: unknown;
  wav?: boolean;
  audio?: string | null;
  extra?: Record<string, unknown>;
}

/** Writes a corpus item in the on-disk layout (same shape as dataset.test.ts). */
function corpusItem(id: string, day: string, text: string, o: ItemOpts = {}): string {
  const dir = path.join(ROOT, "transcriptions", day);
  fs.mkdirSync(dir, { recursive: true });
  const audio = o.audio === undefined ? `raw/${day}/${id}.wav` : o.audio;
  const meta = {
    id,
    ts: `${day}T01:14:52`,
    audio,
    duration_s: 2.5,
    text,
    confidence: 0.8,
    model: "large-v3-turbo",
    language: "pt",
    source: "dictation",
    words:
      o.words ?? text.split(" ").map((w, i) => ({ w, start: i * 0.5, end: i * 0.5 + 0.4, p: 0.7 })),
    validation: o.validation ?? null,
    ready_for_export: false,
    ...o.extra,
  };
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify(meta, null, 2), "utf8");
  if (o.wav !== false && audio) {
    const wav = path.join(ROOT, ...audio.split("/"));
    fs.mkdirSync(path.dirname(wav), { recursive: true });
    fs.writeFileSync(wav, "RIFF");
  }
  return file;
}

const edit = (index: number, originalW: string, correctedW: string): CorrectionEdit => ({
  index,
  originalW,
  correctedW,
});

function byId(records: ExportRecord[]): Record<string, ExportRecord> {
  return Object.fromEntries(records.map((r) => [r.id, r]));
}

describe("label semantics", () => {
  it("word-mode correction: text = corrected, raw ASR kept, metadata carried", () => {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "vamos favar isso", {
      validation: buildValidation("vamos fechar isso", [edit(1, "favar", "fechar")], NOW, "voicecast"),
    });
    const [r] = collectDatasetExport(ROOT).records;
    expect(r).toEqual({
      id: "010000-aaaaaaaa",
      day: "2026-09-18",
      ts: "2026-09-18T01:14:52",
      audio: "raw/2026-09-18/010000-aaaaaaaa.wav",
      audio_path: path.join(path.resolve(ROOT), "raw", "2026-09-18", "010000-aaaaaaaa.wav"),
      audio_exists: true,
      text: "vamos fechar isso",
      raw_text: "vamos favar isso",
      labeled: true,
      label_kind: "corrected",
      word_diff: 1,
      n_edits: 1,
      labeled_by: "voicecast",
      labeled_at: "2026-09-19T12:30:00",
      duration_s: 2.5,
      language: "pt",
      model: "large-v3-turbo",
      source: "dictation",
    } satisfies ExportRecord);
  });

  it("unlabeled item: text = raw ASR, labeled=false, no label fields", () => {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "primeiro ditado");
    const [r] = collectDatasetExport(ROOT).records;
    expect(r.labeled).toBe(false);
    expect(r.label_kind).toBeNull();
    expect(r.text).toBe("primeiro ditado");
    expect(r.raw_text).toBe("primeiro ditado");
    expect(r.n_edits).toBeNull();
    expect(r.labeled_by).toBeNull();
    expect(r.word_diff).toBe(0);
  });

  it("zero-edit save (open + save unchanged) is 'confirmed' and counts as a label by default", () => {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "tudo certo aqui", {
      validation: buildValidation("tudo certo aqui", [], NOW),
    });
    const [r] = collectDatasetExport(ROOT).records;
    expect(r.label_kind).toBe("confirmed");
    expect(r.labeled).toBe(true);
    expect(r.text).toBe("tudo certo aqui");
    expect(r.n_edits).toBe(0);
    expect(r.word_diff).toBe(0);
  });

  it("confirmedCountsAsLabel=false: confirmed stays visible as label_kind but labeled=false", () => {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "tudo certo aqui", {
      validation: buildValidation("tudo certo aqui", [], NOW),
    });
    const [r] = collectDatasetExport(ROOT, { confirmedCountsAsLabel: false }).records;
    expect(r.label_kind).toBe("confirmed");
    expect(r.labeled).toBe(false);
    expect(r.text).toBe("tudo certo aqui");
    expect(r.labeled_by).toBe("voicecast"); // provenance still exported
  });

  it("text-mode rewrite writes n_edits=0 but IS a correction (n_edits is not trusted)", () => {
    // CorpusView text mode (no words) and saveCorrection's rewrite path send edits: []
    corpusItem("010000-aaaaaaaa", "2026-09-18", "manda o relatorio pro joão", {
      words: [],
      validation: buildValidation("manda o relatório pro João amanhã", [], NOW),
    });
    const [r] = collectDatasetExport(ROOT, { confirmedCountsAsLabel: false }).records;
    expect(r.n_edits).toBe(0);
    expect(r.label_kind).toBe("corrected");
    expect(r.labeled).toBe(true);
    expect(r.text).toBe("manda o relatório pro João amanhã");
    expect(r.raw_text).toBe("manda o relatorio pro joão");
    expect(r.word_diff).toBe(3);
  });

  it("case/punctuation-only fixes count as corrections; whitespace-only does not", () => {
    const meta = { id: "x", text: "ok vamos la", words: [] };
    expect(classifyLabel({ ...meta, validation: { corrected_text: "Ok, vamos lá." } }).kind).toBe("corrected");
    expect(classifyLabel({ ...meta, validation: { corrected_text: "  ok   vamos la " } }).kind).toBe("confirmed");
  });

  it("word-mode unchanged save whose rebuilt text drifts from raw `text` is still 'confirmed'", () => {
    // raw text has punctuation the word tokens don't; an unchanged word-mode
    // save stores wordsText(words) — not a human correction
    corpusItem("010000-aaaaaaaa", "2026-09-18", "ok, vamos lá", {
      words: ["ok", "vamos", "lá"].map((w, i) => ({ w, start: i, end: i + 0.5, p: 0.9 })),
      validation: buildValidation("ok vamos lá", [], NOW),
    });
    const [r] = collectDatasetExport(ROOT).records;
    expect(r.label_kind).toBe("confirmed");
    expect(r.text).toBe("ok vamos lá");
  });

  it("validation with blank/missing corrected_text is 'invalid' → never a label, raw text exported", () => {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "um dois", {
      validation: { corrected_text: "   ", ts: "2026-09-19T12:30:00", n_edits: 0, edits: [], labeled_by: "panel" },
    });
    corpusItem("010100-bbbbbbbb", "2026-09-18", "três quatro", { validation: "garbage" });
    const { records, stats } = collectDatasetExport(ROOT);
    for (const r of records) {
      expect(r.label_kind).toBe("invalid");
      expect(r.labeled).toBe(false);
      expect(r.text).toBe(r.raw_text);
      expect(r.labeled_by).toBeNull();
    }
    expect(stats.invalidValidation).toBe(2);
  });
});

describe("audio paths", () => {
  it("missing wav → audio_exists=false; no audio field → nulls", () => {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "sem wav", { wav: false });
    corpusItem("010100-bbbbbbbb", "2026-09-18", "sem campo", { audio: null });
    const r = byId(collectDatasetExport(ROOT).records);
    expect(r["010000-aaaaaaaa"].audio).toBe("raw/2026-09-18/010000-aaaaaaaa.wav");
    expect(r["010000-aaaaaaaa"].audio_path).not.toBeNull();
    expect(r["010000-aaaaaaaa"].audio_exists).toBe(false);
    expect(r["010100-bbbbbbbb"].audio).toBeNull();
    expect(r["010100-bbbbbbbb"].audio_path).toBeNull();
    expect(r["010100-bbbbbbbb"].audio_exists).toBe(false);
  });

  it("Windows-style relative path is normalized to POSIX and resolved", () => {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "win", {
      audio: "raw\\2026-09-18\\010000-aaaaaaaa.wav",
      wav: false,
    });
    fs.mkdirSync(path.join(ROOT, "raw", "2026-09-18"), { recursive: true });
    fs.writeFileSync(path.join(ROOT, "raw", "2026-09-18", "010000-aaaaaaaa.wav"), "RIFF");
    const [r] = collectDatasetExport(ROOT).records;
    expect(r.audio).toBe("raw/2026-09-18/010000-aaaaaaaa.wav");
    expect(r.audio_exists).toBe(true);
  });

  it("audio escaping the root (traversal/absolute) is never resolved", () => {
    const outside = path.join(TMP, "secret.wav");
    fs.writeFileSync(outside, "RIFF");
    corpusItem("010000-aaaaaaaa", "2026-09-18", "a", { audio: "../secret.wav", wav: false });
    corpusItem("010100-bbbbbbbb", "2026-09-18", "b", { audio: outside.replace(/\\/g, "/"), wav: false });
    corpusItem("010200-cccccccc", "2026-09-18", "c", { audio: "C:/Users/x/a.wav", wav: false });
    for (const r of collectDatasetExport(ROOT).records) {
      expect(r.audio_path).toBeNull();
      expect(r.audio_exists).toBe(false);
    }
  });
});

describe("corpus scan", () => {
  it("one record per item, oldest first; unreadable/id-less JSON skipped and counted", () => {
    corpusItem("120000-bbbbbbbb", "2026-09-19", "novo");
    corpusItem("010000-aaaaaaaa", "2026-09-18", "antigo");
    corpusItem("020000-cccccccc", "2026-09-18", "meio");
    const day = path.join(ROOT, "transcriptions", "2026-09-18");
    fs.writeFileSync(path.join(day, "030000-broken.json"), "{quebrado");
    fs.writeFileSync(path.join(day, "040000-noid.json"), JSON.stringify({ text: "sem id" }));
    fs.writeFileSync(path.join(day, "050000-array.json"), "[]");
    fs.writeFileSync(path.join(day, "notes.txt"), "ignored");
    const { records, stats } = collectDatasetExport(ROOT);
    expect(records.map((r) => r.id)).toEqual(["010000-aaaaaaaa", "020000-cccccccc", "120000-bbbbbbbb"]);
    expect(stats).toMatchObject({ files: 6, unreadable: 3, items: 3, exported: 3 });
  });

  it("missing root / missing transcriptions dir → empty, never throws", () => {
    expect(collectDatasetExport(path.join(TMP, "nope")).records).toEqual([]);
    fs.mkdirSync(ROOT, { recursive: true });
    expect(collectDatasetExport(ROOT).stats.items).toBe(0);
  });
});

/**
 * Same id on several days: exactly one line per id, the NEWEST day wins — the
 * rule getDatasetItem / writeDatasetCorrection use, so the export carries the
 * copy the app shows and corrects. Losers are dropped unread → `duplicates`.
 */
describe("one line per id — newest day wins", () => {
  const ID = "010000-aaaaaaaa";
  const linesFor = (records: ExportRecord[], id: string) =>
    toJsonl(records)
      .trimEnd()
      .split("\n")
      .filter((l) => l && JSON.parse(l).id === id);

  it("raw older copy vs corrected newer copy → one winner (the newer, corrected), duplicates=1", () => {
    corpusItem(ID, "2026-09-18", "vamos favar isso"); // raw, never reviewed
    corpusItem(ID, "2026-09-19", "vamos favar isso", {
      validation: buildValidation("vamos fechar isso", [edit(1, "favar", "fechar")], NOW),
    });
    corpusItem("020000-bbbbbbbb", "2026-09-18", "outro item"); // unrelated id untouched
    const { records, stats } = collectDatasetExport(ROOT);

    expect(linesFor(records, ID)).toHaveLength(1);
    const winner = records.find((r) => r.id === ID)!;
    expect(winner).toMatchObject({
      day: "2026-09-19",
      text: "vamos fechar isso",
      raw_text: "vamos favar isso",
      labeled: true,
      label_kind: "corrected",
      audio: `raw/2026-09-19/${ID}.wav`, // the winner's own audio, not the loser's
    });
    expect(records.map((r) => r.id).sort()).toEqual([ID, "020000-bbbbbbbb"]);
    expect(stats).toMatchObject({ files: 3, duplicates: 1, unreadable: 0, items: 2, corrected: 1 });
  });

  it("decided by day, not by label: corrected older copy loses to a raw newer one", () => {
    corpusItem(ID, "2026-09-18", "vamos favar isso", {
      validation: buildValidation("vamos fechar isso", [edit(1, "favar", "fechar")], NOW),
    });
    corpusItem(ID, "2026-09-19", "vamos fechar isso agora"); // re-synced / newer, unreviewed
    const { records, stats } = collectDatasetExport(ROOT);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ day: "2026-09-19", text: "vamos fechar isso agora", labeled: false });
    expect(stats.duplicates).toBe(1);
    // and it's gone from a labeled-only export — no silent fallback to the stale label
    expect(collectDatasetExport(ROOT, { labeledOnly: true }).records).toEqual([]);
  });

  it("three days → newest wins, duplicates counts every dropped copy", () => {
    corpusItem(ID, "2026-09-17", "primeira");
    corpusItem(ID, "2026-09-19", "terceira");
    corpusItem(ID, "2026-09-18", "segunda");
    const { records, stats } = collectDatasetExport(ROOT);
    expect(records.map((r) => `${r.day}:${r.raw_text}`)).toEqual(["2026-09-19:terceira"]);
    expect(stats).toMatchObject({ files: 3, duplicates: 2, items: 1 });
  });

  it("newest copy unreadable → the id is dropped, NOT replaced by the older copy", () => {
    corpusItem(ID, "2026-09-18", "cópia antiga legível");
    const dir = path.join(ROOT, "transcriptions", "2026-09-19");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${ID}.json`), "{quebrado");
    const { records, stats } = collectDatasetExport(ROOT);
    expect(records).toEqual([]);
    expect(stats).toMatchObject({ files: 2, duplicates: 1, unreadable: 1, items: 0 });
  });

  it("newest copy whose id field ≠ filename → unusable, id dropped (never two lines for one id)", () => {
    corpusItem(ID, "2026-09-18", "cópia antiga");
    const file = corpusItem(ID, "2026-09-19", "cópia nova");
    const meta = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...meta, id: "999999-zzzzzzzz" }));
    const { records, stats } = collectDatasetExport(ROOT);
    expect(records).toEqual([]);
    expect(stats).toMatchObject({ duplicates: 1, unreadable: 1, items: 0 });
  });

  it("stats invariant: files = items + duplicates + unreadable", () => {
    corpusItem(ID, "2026-09-17", "a");
    corpusItem(ID, "2026-09-18", "b");
    corpusItem("020000-bbbbbbbb", "2026-09-18", "c");
    corpusItem("020000-bbbbbbbb", "2026-09-19", "d");
    corpusItem("030000-cccccccc", "2026-09-19", "e");
    fs.writeFileSync(path.join(ROOT, "transcriptions", "2026-09-19", "040000-broken.json"), "{");
    const { stats } = collectDatasetExport(ROOT);
    expect(stats).toMatchObject({ files: 6, items: 3, duplicates: 2, unreadable: 1 });
    expect(stats.items + stats.duplicates + stats.unreadable).toBe(stats.files);
  });

  describe("newestPerId (pure)", () => {
    const refs = [
      { day: "2026-09-19", file: "b.json" },
      { day: "2026-09-18", file: "a.json" },
      { day: "2026-09-20", file: "a.json" },
      { day: "2026-09-18", file: "b.json" },
      { day: "2026-09-18", file: "c.json" },
    ];

    it("one winner per id (newest day), losers counted, output oldest first", () => {
      expect(newestPerId(refs)).toEqual({
        winners: [
          { day: "2026-09-18", file: "c.json" },
          { day: "2026-09-19", file: "b.json" },
          { day: "2026-09-20", file: "a.json" },
        ],
        duplicates: 2,
      });
    });

    it("independent of listing order (readdir order is not guaranteed)", () => {
      expect(newestPerId([...refs].reverse())).toEqual(newestPerId(refs));
      expect(newestPerId([])).toEqual({ winners: [], duplicates: 0 });
    });

    it("compares days with the same string order as getDatasetItem's Array#sort()", () => {
      const days = ["2026-09-18", "2026-10-01", "2026-09-30"];
      const viaSort = [...days].sort().at(-1);
      const r = newestPerId(days.map((day) => ({ day, file: "x.json" })));
      expect(r.winners).toEqual([{ day: viaSort, file: "x.json" }]);
    });
  });
});

describe("filters + stats", () => {
  function mixedCorpus(): void {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "vamos favar isso", {
      validation: buildValidation("vamos fechar isso", [edit(1, "favar", "fechar")], NOW),
    });
    corpusItem("010100-bbbbbbbb", "2026-09-18", "tudo certo", {
      validation: buildValidation("tudo certo", [], NOW),
    });
    corpusItem("010200-cccccccc", "2026-09-18", "nunca revisado");
    corpusItem("010300-dddddddd", "2026-09-18", "corrigido sem áudio", {
      wav: false,
      validation: buildValidation("corrigido sem o áudio", [], NOW),
    });
  }

  it("default: every item exported, stats split corrected/confirmed", () => {
    mixedCorpus();
    const { records, stats } = collectDatasetExport(ROOT);
    expect(records).toHaveLength(4);
    expect(stats).toMatchObject({
      items: 4,
      labeled: 3,
      corrected: 2,
      confirmed: 1,
      missingAudio: 1,
      exported: 4,
    });
  });

  it("labeledOnly includes confirmed by default, excludes it with confirmedCountsAsLabel=false", () => {
    mixedCorpus();
    const ids = (o: Parameters<typeof collectDatasetExport>[1]) =>
      collectDatasetExport(ROOT, o).records.map((r) => r.id);
    expect(ids({ labeledOnly: true })).toEqual(["010000-aaaaaaaa", "010100-bbbbbbbb", "010300-dddddddd"]);
    expect(ids({ labeledOnly: true, confirmedCountsAsLabel: false })).toEqual([
      "010000-aaaaaaaa",
      "010300-dddddddd",
    ]);
  });

  it("requireAudio drops items whose wav is missing", () => {
    mixedCorpus();
    const { records, stats } = collectDatasetExport(ROOT, { labeledOnly: true, requireAudio: true });
    expect(records.map((r) => r.id)).toEqual(["010000-aaaaaaaa", "010100-bbbbbbbb"]);
    expect(stats.items).toBe(4); // stats describe the corpus, exported describes the output
    expect(stats.exported).toBe(2);
  });
});

describe("JSONL output", () => {
  it("toJsonl: one parseable object per line, trailing newline, UTF-8 unescaped", () => {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "reunião às três", {
      validation: buildValidation("reunião às três e meia", [], NOW),
    });
    corpusItem("010100-bbbbbbbb", "2026-09-18", "linha\ncom quebra");
    const out = toJsonl(collectDatasetExport(ROOT).records);
    expect(out.endsWith("\n")).toBe(true);
    const lines = out.trimEnd().split("\n");
    expect(lines).toHaveLength(2); // embedded newlines in text don't split records
    expect(lines[0]).toContain("reunião às três e meia");
    expect(JSON.parse(lines[1]).raw_text).toBe("linha com quebra");
    expect(toJsonl([])).toBe("");
  });

  it("writeDatasetExport: atomic write, corpus bytes untouched", () => {
    const file = corpusItem("010000-aaaaaaaa", "2026-09-18", "vamos favar isso", {
      validation: buildValidation("vamos fechar isso", [edit(1, "favar", "fechar")], NOW),
    });
    const before = fs.readFileSync(file);
    const out = path.join(TMP, "exports", "train.jsonl");
    const stats = writeDatasetExport(ROOT, out, { labeledOnly: true });
    expect(stats.exported).toBe(1);
    const lines = fs.readFileSync(out, "utf8").trimEnd().split("\n");
    expect(JSON.parse(lines[0]).text).toBe("vamos fechar isso");
    expect(fs.readdirSync(path.dirname(out))).toEqual(["train.jsonl"]); // no .tmp left
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("refuses to write the export inside the corpus root", () => {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "x");
    expect(() => writeDatasetExport(ROOT, path.join(ROOT, "export.jsonl"))).toThrow(/inside the corpus/);
  });
});

describe("toExportRecord (pure)", () => {
  it("no id → null; non-string fields are nulled, not passed through", () => {
    const ctx = { root: "/data", day: "2026-09-18" };
    expect(toExportRecord({ text: "x" }, ctx)).toBeNull();
    const r = toExportRecord({ id: "a", text: 42, duration_s: "2.5", language: 7, audio: "raw/a.wav" }, ctx)!;
    expect(r.raw_text).toBe("");
    expect(r.duration_s).toBeNull();
    expect(r.language).toBeNull();
    expect(r.audio_exists).toBe(false); // no audioExists probe → false, never assumed
  });
});

/**
 * runDatasetExport is the single runner behind dataset:export-jsonl (IPC),
 * `voicecast --export-dataset=` and the CLI. IPC calls it WITHOUT cwd; the
 * flag/CLI pass process.cwd().
 */
describe("runDatasetExport (shared by IPC / --export-dataset / CLI)", () => {
  function smallCorpus(): void {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "vamos favar isso", {
      validation: buildValidation("vamos fechar isso", [edit(1, "favar", "fechar")], NOW),
    });
    corpusItem("010100-bbbbbbbb", "2026-09-18", "tudo certo", {
      validation: buildValidation("tudo certo", [], NOW),
    });
    corpusItem("010200-cccccccc", "2026-09-18", "nunca revisado");
  }

  it("ok result: exactly the IPC contract shape, JSON-serializable, file written", () => {
    smallCorpus();
    const out = path.join(TMP, "train.jsonl");
    const r = runDatasetExport({ outPath: out }, { root: ROOT });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(JSON.parse(JSON.stringify(r))).toEqual(r); // crosses the IPC port intact
    expect(Object.keys(r).sort()).toEqual(["ok", "out", "root", "stats"]);
    // same key set pinned in tests/ipc-contract.test.ts (DatasetExportStats)
    expect(Object.keys(r.stats).sort()).toEqual([
      "confirmed",
      "corrected",
      "duplicates",
      "exported",
      "files",
      "invalidValidation",
      "items",
      "labeled",
      "missingAudio",
      "outOfWindow",
      "unreadable",
    ]);
    expect(r.out).toBe(out);
    expect(r.root).toBe(path.resolve(ROOT));
    expect(r.stats).toMatchObject({ items: 3, labeled: 2, exported: 3 });
    expect(fs.readFileSync(out, "utf8").trimEnd().split("\n")).toHaveLength(3);
  });

  it("request options map to the export options", () => {
    smallCorpus();
    const out = path.join(TMP, "train.jsonl");
    const ids = () => fs.readFileSync(out, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l).id);
    expect(runDatasetExport({ outPath: out, labeledOnly: true }, { root: ROOT }).ok).toBe(true);
    expect(ids()).toEqual(["010000-aaaaaaaa", "010100-bbbbbbbb"]);
    const strict = runDatasetExport(
      { outPath: out, labeledOnly: true, confirmedCountsAsLabel: false },
      { root: ROOT },
    );
    expect(strict.ok && strict.stats.exported).toBe(1);
    expect(ids()).toEqual(["010000-aaaaaaaa"]);
    // requireAudio is CLI-only (context, not request)
    const withAudio = runDatasetExport({ outPath: out }, { root: ROOT, requireAudio: true });
    expect(withAudio.ok && withAudio.stats.exported).toBe(3);
  });

  it("relative outPath: rejected without cwd (IPC), resolved against cwd (flag/CLI)", () => {
    smallCorpus();
    expect(runDatasetExport({ outPath: "train.jsonl" }, { root: ROOT })).toEqual({
      ok: false,
      kind: "invalid-request",
      error: "outPath must be absolute: train.jsonl",
    });
    const r = runDatasetExport({ outPath: "exports/train.jsonl" }, { root: ROOT, cwd: TMP });
    expect(r.ok && r.out).toBe(path.join(TMP, "exports", "train.jsonl"));
    expect(fs.existsSync(path.join(TMP, "exports", "train.jsonl"))).toBe(true);
  });

  it("invalid requests → { ok: false, error }, never throws, nothing written", () => {
    smallCorpus();
    const out = path.join(TMP, "x.jsonl");
    const bad: unknown[] = [
      null,
      "train.jsonl",
      [],
      {},
      { outPath: "" },
      { outPath: 42 },
      { outPath: path.join(TMP, "train.json") }, // wrong extension
      { outPath: path.join(TMP, "notes.txt") },
      { outPath: out, labeledOnly: "yes" },
      { outPath: out, confirmedCountsAsLabel: 0 },
    ];
    for (const req of bad) {
      const r = runDatasetExport(req, { root: ROOT, cwd: TMP });
      expect(r.ok, JSON.stringify(req)).toBe(false);
    }
    expect(fs.readdirSync(TMP)).toEqual(["datasets"]);
  });

  it("missing dataset: not configured / no transcriptions dir → error, no empty file", () => {
    const out = path.join(TMP, "train.jsonl");
    const none = runDatasetExport({ outPath: out }, { root: null });
    expect(none.ok).toBe(false);
    expect(!none.ok && none.error).toMatch(/VOICECAST_DATASET_DIR/);
    const empty = runDatasetExport({ outPath: out }, { root: path.join(TMP, "nope") });
    expect(!empty.ok && empty.error).toMatch(/no transcriptions/);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("write failures (out inside the corpus) come back as errors, not exceptions", () => {
    smallCorpus();
    const r = runDatasetExport({ outPath: path.join(ROOT, "train.jsonl") }, { root: ROOT });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/inside the corpus/);
  });
});

describe("exportRequestFromArgv (voicecast --export-dataset=)", () => {
  const base = ["/opt/voicecast/voicecast"];

  it("absent flag → null (normal app boot)", () => {
    expect(exportRequestFromArgv(base)).toBeNull();
    expect(exportRequestFromArgv([...base, "--open-corpus", "--labeled-only"])).toBeNull();
    expect(exportRequestFromArgv([...base, "--export-datasets=x.jsonl"])).toBeNull();
  });

  it("parses OUT (keeps '=' inside the path) and companion flags", () => {
    expect(exportRequestFromArgv([...base, "--export-dataset=out/train.jsonl"])).toEqual({
      outPath: "out/train.jsonl",
    });
    expect(exportRequestFromArgv(["electron", ".", "--export-dataset=C:\\a=b\\t.jsonl"])).toEqual({
      outPath: "C:\\a=b\\t.jsonl",
    });
    expect(
      exportRequestFromArgv([...base, "--labeled-only", "--export-dataset=t.jsonl", "--no-confirmed-label"]),
    ).toEqual({ outPath: "t.jsonl", labeledOnly: true, confirmedCountsAsLabel: false });
  });

  it("bare flag → empty outPath, which the runner rejects (exit 2, not a silent app boot)", () => {
    const req = exportRequestFromArgv([...base, "--export-dataset"]);
    expect(req).toEqual({ outPath: "" });
    const r = runDatasetExport(req, { root: ROOT, cwd: TMP });
    expect(r).toEqual({ ok: false, kind: "invalid-request", error: "outPath is required" });
    expect(exitCodeFor(r)).toBe(2);
  });
});

/**
 * Day window (--since / --until, inclusive) on the corpus day dir — applied
 * after newest-day-wins, before any file is read. Same runner for CLI, flag, IPC.
 */
describe("day window --since / --until", () => {
  /** 3 days × 2 items (+ labels so the other stats have something to count). */
  function threeDays(): void {
    for (const day of ["2026-09-17", "2026-09-18", "2026-09-19"]) {
      const dd = day.slice(-2);
      corpusItem(`01${dd}00-aaaaaaaa`, day, `primeiro do dia ${dd}`);
      corpusItem(`02${dd}00-bbbbbbbb`, day, `segundo do dia ${dd}`, {
        validation: buildValidation(`segundo corrigido ${dd}`, [], NOW),
      });
    }
  }
  const days = (records: ExportRecord[]) => records.map((r) => r.day);
  const reconciles = (st: ReturnType<typeof collectDatasetExport>["stats"]) =>
    st.items + st.duplicates + st.unreadable + st.outOfWindow === st.files;

  it("--since keeps that day and everything after it", () => {
    threeDays();
    const { records, stats } = collectDatasetExport(ROOT, { since: "2026-09-18" });
    expect(days(records)).toEqual(["2026-09-18", "2026-09-18", "2026-09-19", "2026-09-19"]);
    expect(stats).toMatchObject({ files: 6, items: 4, outOfWindow: 2, labeled: 2, exported: 4 });
    expect(reconciles(stats)).toBe(true);
  });

  it("--since + --until is an inclusive range (both ends kept)", () => {
    threeDays();
    const both = collectDatasetExport(ROOT, { since: "2026-09-17", until: "2026-09-18" });
    expect([...new Set(days(both.records))]).toEqual(["2026-09-17", "2026-09-18"]);
    expect(both.stats).toMatchObject({ items: 4, outOfWindow: 2 });
    // single-day window: since === until
    const one = collectDatasetExport(ROOT, { since: "2026-09-18", until: "2026-09-18" });
    expect(days(one.records)).toEqual(["2026-09-18", "2026-09-18"]);
    expect(one.stats).toMatchObject({ items: 2, outOfWindow: 4 });
    // --until alone
    const upTo = collectDatasetExport(ROOT, { until: "2026-09-17" });
    expect(days(upTo.records)).toEqual(["2026-09-17", "2026-09-17"]);
    for (const r of [both, one, upTo]) expect(reconciles(r.stats)).toBe(true);
  });

  it("out-of-range drops are counted in outOfWindow, separately from the other filters", () => {
    threeDays();
    const none = collectDatasetExport(ROOT, { since: "2026-09-20" });
    expect(none.records).toEqual([]);
    expect(none.stats).toMatchObject({ files: 6, items: 0, outOfWindow: 6, exported: 0 });
    // window + labeledOnly: outOfWindow = window drops only; labeledOnly drops show as items - exported
    const w = collectDatasetExport(ROOT, { since: "2026-09-19", labeledOnly: true });
    expect(w.stats).toMatchObject({ items: 2, outOfWindow: 4, labeled: 1, exported: 1 });
    // no window → nothing counted
    expect(collectDatasetExport(ROOT).stats.outOfWindow).toBe(0);
  });

  it("applies AFTER newest-day-wins: an out-of-window winner never lets an older copy back in", () => {
    corpusItem("010000-aaaaaaaa", "2026-09-18", "cópia antiga");
    corpusItem("010000-aaaaaaaa", "2026-09-19", "cópia nova");
    const { records, stats } = collectDatasetExport(ROOT, { until: "2026-09-18" });
    expect(records).toEqual([]); // NOT the stale 09-18 copy
    expect(stats).toMatchObject({ files: 2, duplicates: 1, outOfWindow: 1, items: 0 });
    expect(reconciles(stats)).toBe(true);
  });

  it("out-of-window files are never read (corrupt one outside → outOfWindow, not unreadable)", () => {
    threeDays();
    fs.writeFileSync(path.join(ROOT, "transcriptions", "2026-09-17", "030000-broken.json"), "{quebrado");
    const { stats } = collectDatasetExport(ROOT, { since: "2026-09-18" });
    expect(stats).toMatchObject({ unreadable: 0, outOfWindow: 3, items: 4 });
    expect(reconciles(stats)).toBe(true);
  });

  it("with a window, a day dir that isn't a date can't be placed → out; without one it's kept", () => {
    corpusItem("010000-aaaaaaaa", "importados", "dia sem data");
    corpusItem("020000-bbbbbbbb", "2026-09-18", "dia normal");
    expect(collectDatasetExport(ROOT).stats.items).toBe(2);
    const w = collectDatasetExport(ROOT, { since: "2026-01-01" });
    expect(w.records.map((r) => r.id)).toEqual(["020000-bbbbbbbb"]);
    expect(w.stats.outOfWindow).toBe(1);
  });

  describe("pure date checks", () => {
    it("isCorpusDay: strict YYYY-MM-DD that is a real calendar date", () => {
      for (const ok of ["2026-09-18", "2024-02-29", "2026-12-31"]) expect(isCorpusDay(ok), ok).toBe(true);
      const bad = ["", "2026-9-18", "2026-09-18T00:00", " 2026-09-18", "2026/09/18", "18-09-2026",
        "2026-13-01", "2026-00-10", "2026-02-30", "2025-02-29", "2026-09-31", "yesterday", 20260918, null];
      for (const b of bad) expect(isCorpusDay(b), String(b)).toBe(false);
    });

    it("dayWindowError: malformed or inverted → message; valid/absent → null", () => {
      expect(dayWindowError({})).toBeNull();
      expect(dayWindowError({ since: "2026-09-18", until: "2026-09-18" })).toBeNull();
      expect(dayWindowError({ since: "2026-9-18" })).toMatch(/^since must be a real date/);
      expect(dayWindowError({ until: "2026-02-30" })).toMatch(/^until must be a real date/);
      expect(dayWindowError({ since: 20260918 })).toMatch(/^since must be/);
      expect(dayWindowError({ since: "2026-09-19", until: "2026-09-18" })).toMatch(/after until/);
    });

    it("inDayWindow is inclusive at both ends", () => {
      const w = { since: "2026-09-18", until: "2026-09-19" };
      expect(["2026-09-17", "2026-09-18", "2026-09-19", "2026-09-20"].map((d) => inDayWindow(d, w))).toEqual([
        false, true, true, false,
      ]);
    });
  });

  describe("one runner, three entry points", () => {
    beforeEach(() => {
      threeDays();
      vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());
    const out = () => path.join(TMP, "train.jsonl");
    const lines = () => fs.readFileSync(out(), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l).day);

    it("CLI: --since/--until (both spellings) filter and exit 0", () => {
      const env = { VOICECAST_DATASET_DIR: ROOT };
      expect(runExportCli(["--", "--out", out(), "--since", "2026-09-18"], env, TMP)).toBe(0);
      expect(lines()).toEqual(["2026-09-18", "2026-09-18", "2026-09-19", "2026-09-19"]);
      expect(runExportCli(["--out", out(), "--since=2026-09-18", "--until=2026-09-18"], env, TMP)).toBe(0);
      expect(lines()).toEqual(["2026-09-18", "2026-09-18"]);
    });

    it("CLI: malformed date → exit 2 (usage), nothing written — never silently ignored", () => {
      const env = { VOICECAST_DATASET_DIR: ROOT };
      const cases = [
        ["--since", "2026-13-01"],
        ["--until", "18/09/2026"],
        ["--since=2026-02-30"],
        ["--since"], // value missing
        ["--since", "--labeled-only"], // value missing, next flag isn't a date
        ["--since", "2026-09-19", "--until", "2026-09-18"], // inverted window
      ];
      for (const c of cases) {
        expect(runExportCli(["--out", out(), ...c], env, TMP), c.join(" ")).toBe(2);
      }
      expect(fs.existsSync(out())).toBe(false);
      // contrast: a missing dataset is a failure (1), not a usage error
      expect(runExportCli(["--out", out(), "--since", "2026-09-18"], {}, TMP)).toBe(1);
    });

    it("--export-dataset= argv → request carries the window (validated by the same runner)", () => {
      const req = exportRequestFromArgv(["voicecast", `--export-dataset=${out()}`, "--since", "2026-09-19"]);
      expect(req).toEqual({ outPath: out(), since: "2026-09-19" });
      const r = runDatasetExport(req, { root: ROOT, cwd: TMP });
      expect(r.ok && r.stats).toMatchObject({ items: 2, outOfWindow: 4 });
      const bad = runDatasetExport(exportRequestFromArgv(["voicecast", `--export-dataset=${out()}`, "--until=2026-9-1"]), {
        root: ROOT,
        cwd: TMP,
      });
      expect(bad).toMatchObject({ ok: false, kind: "invalid-request" });
      expect(exitCodeFor(bad)).toBe(2);
    });

    it("IPC request: since/until strings filter; non-strings / malformed → invalid-request", () => {
      const r = runDatasetExport({ outPath: out(), since: "2026-09-18", until: "2026-09-18" }, { root: ROOT });
      expect(r.ok && r.stats).toMatchObject({ items: 2, outOfWindow: 4, exported: 2 });
      for (const bad of [{ since: 20260918 }, { until: null }, { since: "2026-09-18 " }, { until: "" }]) {
        const f = runDatasetExport({ outPath: out(), ...bad }, { root: ROOT });
        expect(f, JSON.stringify(bad)).toMatchObject({ ok: false, kind: "invalid-request" });
      }
    });
  });
});

/**
 * Docs drift guard: the README's "Dataset export → Record schema" table must
 * list exactly the keys a real exported record has. Add/rename/remove a field
 * in either place without the other and this fails.
 */
describe("README schema ↔ exported record", () => {
  it("documented keys === keys of a real record", () => {
    const readme = fs.readFileSync(path.join(__dirname, "..", "README.md"), "utf8");
    const section = readme.split(/^## Dataset export$/m)[1];
    expect(section, "README has no '## Dataset export' section").toBeDefined();
    const table = section!.split(/^### Record schema$/m)[1]?.split(/^#{2,3} /m)[0];
    expect(table, "README has no '### Record schema' table").toBeDefined();
    const documented = [...table!.matchAll(/^\|\s*`([a-z_]+)`\s*\|/gm)].map((m) => m[1]);
    expect(new Set(documented).size, "duplicate rows in the README table").toBe(documented.length);

    corpusItem("010000-aaaaaaaa", "2026-09-18", "vamos favar isso", {
      validation: buildValidation("vamos fechar isso", [edit(1, "favar", "fechar")], NOW),
    });
    const [record] = collectDatasetExport(ROOT).records;
    expect(documented.sort()).toEqual(Object.keys(record).sort());
  });
});
