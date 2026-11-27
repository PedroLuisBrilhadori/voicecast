/**
 * PURE corpus → training JSONL transform (no electron, no fs).
 *
 * Input: one parsed corpus JSON (`transcriptions/YYYY-MM-DD/<id>.json`, see
 * corrections.ts for the schema). Output: one flat record per item, ready to
 * be a JSONL line for a fine-tuning run.
 *
 * Label semantics — the part that needs care:
 *
 * - `validation.n_edits` is NOT a reliable "did the text change" signal.
 *   Text-mode saves (items without `words`, and the session editor's full
 *   rewrite path) always send `edits: []`, so the corpus gets `n_edits: 0`
 *   even when the text was rewritten. Conversely a word-mode save with no
 *   changes also writes `n_edits: 0`. So the label kind is derived by
 *   COMPARING TEXTS (whitespace-normalized), never from n_edits.
 * - `corrected`: validation's corrected_text differs from the raw ASR.
 * - `confirmed`: a human saved a validation whose text equals the raw ASR
 *   (the "open, save without changing" case). Whether this counts as a label
 *   is a policy decision → `confirmedCountsAsLabel` (default true: parity with
 *   the app, where any validation block shows as ✓ / labeled=1).
 * - a validation block with a missing/blank corrected_text is `invalid` and is
 *   never treated as a label (the raw ASR text is exported instead).
 */
import path from "node:path";
import { diffWordCount, isValidItemId, wordsText, type TimedWord } from "./corrections";

export type LabelKind = "corrected" | "confirmed" | "invalid" | null;

export interface ExportOptions {
  /**
   * Does a zero-change review (corrected_text == raw ASR text) count as a
   * label? Controls both `labeled` and the `labeledOnly` filter. The record's
   * `label_kind` says "confirmed" either way, so downstream can still split.
   */
  confirmedCountsAsLabel?: boolean;
  /** Emit only items whose `labeled` is true. */
  labeledOnly?: boolean;
  /** Emit only items whose wav exists on disk (needs `audioExists`). */
  requireAudio?: boolean;
  /** Day window, inclusive, on the corpus day dir (YYYY-MM-DD). See inDayWindow. */
  since?: string;
  until?: string;
}

/** One JSONL line. snake_case to match the corpus on disk. */
export interface ExportRecord {
  id: string;
  /** Corpus day dir (YYYY-MM-DD). */
  day: string;
  ts: string | null;
  /** Audio path as stored in the corpus, relative to the dataset root (POSIX). */
  audio: string | null;
  /** Absolute audio path resolved against the dataset root (null if missing/unsafe). */
  audio_path: string | null;
  audio_exists: boolean;
  /** Training target: corrected text when labeled, raw ASR text otherwise. */
  text: string;
  /** Raw ASR text — never modified in the corpus. */
  raw_text: string;
  labeled: boolean;
  label_kind: LabelKind;
  /** Word-level edit distance raw → target (computed; n_edits from the corpus is unreliable). */
  word_diff: number;
  /** n_edits exactly as recorded in the validation block (informational). */
  n_edits: number | null;
  labeled_by: string | null;
  labeled_at: string | null;
  duration_s: number | null;
  language: string | null;
  model: string | null;
  source: string | null;
}

/**
 * Export summary — returned by the CLI, the IPC channel and --export-dataset.
 * Invariant: files = items + duplicates + unreadable + outOfWindow.
 */
export interface ExportStats {
  /** *.json files seen under transcriptions/<day>/. */
  files: number;
  /**
   * winning copies that couldn't be used: unparseable / not an object / no id /
   * id field ≠ filename / unsafe id. The id is then NOT exported at all — no
   * fallback to an older copy (the app can't open it either).
   */
  unreadable: number;
  /** older copies dropped because the same id exists on a newer day (never read). */
  duplicates: number;
  /**
   * ids whose winning copy's day is outside --since/--until (never read). The
   * window applies AFTER newest-day-wins, so an older in-window copy of such an
   * id is a duplicate, not a substitute.
   */
  outOfWindow: number;
  /** corpus items in the window, before the other filters — exactly one per id. */
  items: number;
  labeled: number;
  corrected: number;
  confirmed: number;
  invalidValidation: number;
  missingAudio: number;
  /** records actually emitted (after filters). */
  exported: number;
}

// ── day window (--since / --until) ───────────────────────────────

/** Strict YYYY-MM-DD that is also a real calendar date (2026-02-30 is not). */
export function isCorpusDay(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** Window check for untrusted input: error message, or null when valid. */
export function dayWindowError(w: { since?: unknown; until?: unknown }): string | null {
  for (const key of ["since", "until"] as const) {
    const v = w[key];
    if (v !== undefined && !isCorpusDay(v)) {
      return `${key} must be a real date as YYYY-MM-DD, got ${JSON.stringify(v)}`;
    }
  }
  if (isCorpusDay(w.since) && isCorpusDay(w.until) && w.since > w.until) {
    return `since (${w.since}) is after until (${w.until}) — the window is empty`;
  }
  return null;
}

/**
 * Is this corpus day inside the (inclusive) window? No bounds → everything is
 * in. With a bound set, a day dir that isn't a YYYY-MM-DD date can't be placed
 * in the window and is out. YYYY-MM-DD compares correctly as a string.
 */
export function inDayWindow(day: string, w: { since?: string; until?: string }): boolean {
  if (w.since === undefined && w.until === undefined) return true;
  if (!isCorpusDay(day)) return false;
  if (w.since !== undefined && day < w.since) return false;
  if (w.until !== undefined && day > w.until) return false;
  return true;
}

/** A corpus file as found on disk: transcriptions/<day>/<file>. */
export interface CorpusFileRef {
  day: string;
  /** "<id>.json" */
  file: string;
}

/** "<id>.json" → "<id>" (the id the app looks files up by). */
export const idFromFile = (file: string): string => file.replace(/\.json$/, "");

/**
 * One winner per id — the NEWEST day wins, exactly like getDatasetItem /
 * writeDatasetCorrection in main/dataset.ts: day dirs sorted with the default
 * string sort, last `<day>/<id>.json` match taken. So the exported copy is the
 * one the app shows and writes corrections into.
 *
 * Decided on the filename BEFORE anything is read, like the app: if the
 * winner later turns out unreadable, the id is dropped — never replaced by an
 * older copy. Every losing copy counts as one duplicate.
 *
 * Winners come back oldest first (day, then file) — deterministic output.
 */
export function newestPerId(refs: readonly CorpusFileRef[]): {
  winners: CorpusFileRef[];
  duplicates: number;
} {
  const byId = new Map<string, CorpusFileRef>();
  let duplicates = 0;
  for (const ref of refs) {
    const id = idFromFile(ref.file);
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, ref);
      continue;
    }
    duplicates++;
    if (ref.day > prev.day) byId.set(id, ref); // same string order as Array#sort()
  }
  const winners = [...byId.values()].sort((a, b) =>
    a.day !== b.day ? (a.day < b.day ? -1 : 1) : a.file < b.file ? -1 : a.file > b.file ? 1 : 0,
  );
  return { winners, duplicates };
}

/**
 * Parsed winner → usable corpus meta, or null (counted as unreadable). The id
 * field must match the filename: the app opens items by `<id>.json`, so a
 * mismatched file can be listed but not opened — and keeping it could emit
 * the same id twice.
 */
export function metaForFile(parsed: unknown, file: string): Record<string, unknown> | null {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const id = idFromFile(file);
  const meta = parsed as Record<string, unknown>;
  if (!isValidItemId(id) || meta.id !== id) return null;
  return meta;
}

/** Context the (impure) caller supplies for one item. */
export interface ItemContext {
  /** Dataset root (absolute) — used to resolve `audio`. */
  root: string;
  /** Day dir the JSON was found in. */
  day: string;
  /** Whether a file exists at the resolved audio path (caller checks fs). */
  audioExists?: (absPath: string) => boolean;
}

/** Whitespace normalization used everywhere in the correction flow. */
export function normText(s: unknown): string {
  return typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Classifies the item's validation block. Texts are compared after whitespace
 * normalization only — case/punctuation fixes ARE corrections for ASR.
 * A word-mode save rebuilds the text from `words`, which can drift from the
 * raw `text` in spacing/punctuation; matching either counts as "confirmed".
 */
export function classifyLabel(meta: Record<string, unknown>): {
  kind: LabelKind;
  correctedText: string | null;
} {
  const v = meta.validation;
  if (v === null || v === undefined) return { kind: null, correctedText: null };
  if (typeof v !== "object" || Array.isArray(v)) return { kind: "invalid", correctedText: null };
  const corrected = normText((v as Record<string, unknown>).corrected_text);
  if (!corrected) return { kind: "invalid", correctedText: null };
  const raw = normText(meta.text);
  const fromWords = Array.isArray(meta.words) ? wordsText(meta.words as TimedWord[]) : "";
  const same = corrected === raw || (fromWords !== "" && corrected === fromWords);
  return { kind: same ? "confirmed" : "corrected", correctedText: corrected };
}

/**
 * Resolves the corpus `audio` field against the root. Rejects absolute paths
 * and anything escaping the root (corpus JSON is data, not trusted paths).
 */
export function resolveAudio(root: string, audio: unknown): { rel: string | null; abs: string | null } {
  const rel = str(audio);
  if (!rel) return { rel: null, abs: null };
  const posixRel = rel.replace(/\\/g, "/");
  if (path.posix.isAbsolute(posixRel) || /^[a-zA-Z]:/.test(posixRel)) return { rel: posixRel, abs: null };
  const base = path.resolve(root);
  const abs = path.resolve(base, ...posixRel.split("/"));
  if (abs !== base && !abs.startsWith(base + path.sep)) return { rel: posixRel, abs: null };
  return { rel: posixRel, abs };
}

/** Corpus meta → export record. Returns null for items without an id. */
export function toExportRecord(
  meta: Record<string, unknown>,
  ctx: ItemContext,
  opts: ExportOptions = {},
): ExportRecord | null {
  const id = str(meta.id);
  if (!id) return null;
  const confirmedCounts = opts.confirmedCountsAsLabel ?? true;
  const raw = normText(meta.text);
  const { kind, correctedText } = classifyLabel(meta);
  const labeled = kind === "corrected" || (kind === "confirmed" && confirmedCounts);
  const text = labeled && correctedText !== null ? correctedText : raw;
  const v = (kind && kind !== "invalid" ? meta.validation : null) as Record<string, unknown> | null;
  const audio = resolveAudio(ctx.root, meta.audio);
  return {
    id,
    day: ctx.day,
    ts: str(meta.ts),
    audio: audio.rel,
    audio_path: audio.abs,
    audio_exists: audio.abs !== null && (ctx.audioExists?.(audio.abs) ?? false),
    text,
    raw_text: raw,
    labeled,
    label_kind: kind,
    word_diff: diffWordCount(raw, text),
    n_edits: v ? num(v.n_edits) : null,
    labeled_by: v ? str(v.labeled_by) : null,
    labeled_at: v ? str(v.ts) : null,
    duration_s: num(meta.duration_s),
    language: str(meta.language),
    model: str(meta.model),
    source: str(meta.source),
  };
}

/** Applies the output filters (labeledOnly / requireAudio). */
export function keepRecord(r: ExportRecord, opts: ExportOptions = {}): boolean {
  if (opts.labeledOnly && !r.labeled) return false;
  if (opts.requireAudio && !r.audio_exists) return false;
  return true;
}

/** Records → JSONL text (one object per line, UTF-8, trailing newline). */
export function toJsonl(records: ExportRecord[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : "");
}
