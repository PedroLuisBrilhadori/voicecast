/**
 * Corpus → training JSONL export: the fs side (scan + atomic write).
 *
 * Deliberately does NOT import ./dataset or ./logging — those pull in
 * electron (logging → app.getPath). Only node:fs/path + the pure transform in
 * shared/dataset-export, so it runs under plain node/vitest with no app, no
 * database and no ASR backend.
 *
 * Read rules mirror dataset.ts: `transcriptions/<day>/<id>.json`, exactly one
 * record per id, and when the same id exists on more than one day the NEWEST
 * day wins (newestPerId — same as getDatasetItem / writeDatasetCorrection).
 * Older copies are dropped unread and counted in `duplicates`.
 *
 * runDatasetExport is the ONE entry point shared by the dataset:export-jsonl
 * IPC handler, `voicecast --export-dataset=OUT.jsonl` and the standalone CLI —
 * all three validate the request the same way and return the same object.
 */
import fs from "node:fs";
import path from "node:path";
import { datasetRootFrom } from "../shared/corrections";
import {
  dayWindowError,
  inDayWindow,
  keepRecord,
  metaForFile,
  newestPerId,
  toExportRecord,
  toJsonl,
  type CorpusFileRef,
  type ExportOptions,
  type ExportRecord,
  type ExportStats,
} from "../shared/dataset-export";
import type { DatasetExportRequest, DatasetExportResult } from "../shared/ipc";

export type { ExportStats };

export interface ExportResult {
  records: ExportRecord[];
  stats: ExportStats;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Scans the corpus and builds the (filtered) records, oldest first. */
export function collectDatasetExport(root: string, opts: ExportOptions = {}): ExportResult {
  const stats: ExportStats = {
    files: 0,
    unreadable: 0,
    duplicates: 0,
    outOfWindow: 0,
    items: 0,
    labeled: 0,
    corrected: 0,
    confirmed: 0,
    invalidValidation: 0,
    missingAudio: 0,
    exported: 0,
  };
  const windowError = dayWindowError(opts);
  if (windowError) throw new Error(windowError); // runDatasetExport validates first
  const absRoot = path.resolve(root);
  const trDir = path.join(absRoot, "transcriptions");
  if (!isDir(trDir)) return { records: [], stats };

  // 1. list every <day>/<id>.json (no reads yet)
  const refs: CorpusFileRef[] = [];
  const days = fs.readdirSync(trDir).filter((d) => isDir(path.join(trDir, d)));
  for (const day of days) {
    try {
      for (const file of fs.readdirSync(path.join(trDir, day))) {
        if (file.endsWith(".json")) refs.push({ day, file });
      }
    } catch {
      continue;
    }
  }
  stats.files = refs.length;

  // 2. newest day wins per id (pure — same rule as getDatasetItem); losers are never read
  const { winners, duplicates } = newestPerId(refs);
  stats.duplicates = duplicates;

  // 3. day window on the winner's day — AFTER dedup, so an out-of-window newest
  //    copy never lets an older in-window copy back in; out-of-window files are never read
  const inWindow = winners.filter((w) => inDayWindow(w.day, opts));
  stats.outOfWindow = winners.length - inWindow.length;

  // 4. read in-window winners only; an unusable winner drops its id (no fallback)
  const read: ExportRecord[] = [];
  for (const { day, file } of inWindow) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(trDir, day, file), "utf8"));
    } catch {
      stats.unreadable++;
      continue;
    }
    const meta = metaForFile(parsed, file);
    const rec = meta && toExportRecord(meta, { root: absRoot, day, audioExists: (p) => fs.existsSync(p) }, opts);
    if (!rec) {
      stats.unreadable++;
      continue;
    }
    read.push(rec);
  }

  const records: ExportRecord[] = [];
  for (const r of read) {
    stats.items++;
    if (r.labeled) stats.labeled++;
    if (r.label_kind === "corrected") stats.corrected++;
    if (r.label_kind === "confirmed") stats.confirmed++;
    if (r.label_kind === "invalid") stats.invalidValidation++;
    if (!r.audio_exists) stats.missingAudio++;
    if (keepRecord(r, opts)) records.push(r);
  }
  stats.exported = records.length;
  return { records, stats };
}

/**
 * Writes the JSONL to `outFile` atomically (tmp + rename — same rule as the
 * corpus writes). The output must not live inside the corpus root.
 */
export function writeDatasetExport(root: string, outFile: string, opts: ExportOptions = {}): ExportStats {
  const absRoot = path.resolve(root);
  const absOut = path.resolve(outFile);
  if (absOut === absRoot || absOut.startsWith(absRoot + path.sep)) {
    throw new Error(`refusing to write the export inside the corpus: ${absOut}`);
  }
  const { records, stats } = collectDatasetExport(absRoot, opts);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const tmp = `${absOut}.tmp`;
  fs.writeFileSync(tmp, toJsonl(records), "utf8");
  fs.renameSync(tmp, absOut);
  return stats;
}

export interface RunExportContext {
  /** Dataset root (datasetRootFrom(env) — null = not configured). */
  root: string | null;
  /**
   * Base dir for a relative outPath (CLI / --export-dataset=). Omitted → a
   * relative outPath is rejected (IPC: the main process cwd means nothing to
   * the renderer).
   */
  cwd?: string;
  /** CLI-only filter, not part of the IPC contract. */
  requireAudio?: boolean;
}

const optBool = (v: unknown): boolean | undefined | "bad" =>
  v === undefined ? undefined : typeof v === "boolean" ? v : "bad";

type ExportFailure = Extract<DatasetExportResult, { ok: false }>;
const invalid = (error: string): ExportFailure => ({ ok: false, kind: "invalid-request", error });
const failed = (error: string): ExportFailure => ({ ok: false, kind: "failed", error });

/**
 * Validates an (untrusted) export request and runs it. Never throws: every
 * failure comes back as { ok: false, kind, error } — "invalid-request" when the
 * request is wrong (exit 2), "failed" when the export couldn't run (exit 1).
 */
export function runDatasetExport(raw: unknown, ctx: RunExportContext): DatasetExportResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return invalid("invalid export request");
  }
  const req = raw as Partial<Record<keyof DatasetExportRequest, unknown>>;
  const outPath = typeof req.outPath === "string" ? req.outPath.trim() : "";
  if (!outPath) return invalid("outPath is required");
  if (!/\.jsonl$/i.test(outPath)) return invalid(`outPath must end in .jsonl: ${outPath}`);
  if (!path.isAbsolute(outPath) && ctx.cwd === undefined) {
    return invalid(`outPath must be absolute: ${outPath}`);
  }
  const labeledOnly = optBool(req.labeledOnly);
  const confirmedCountsAsLabel = optBool(req.confirmedCountsAsLabel);
  if (labeledOnly === "bad" || confirmedCountsAsLabel === "bad") {
    return invalid("labeledOnly / confirmedCountsAsLabel must be booleans");
  }
  const windowError = dayWindowError({ since: req.since, until: req.until });
  if (windowError) return invalid(windowError);
  const since = req.since as string | undefined;
  const until = req.until as string | undefined;
  if (!ctx.root) {
    return failed("voice dataset not found (VOICECAST_DATASET_DIR / %LOCALAPPDATA%\\voice-dictation\\datasets)");
  }
  const root = path.resolve(ctx.root);
  if (!isDir(path.join(root, "transcriptions"))) {
    return failed(`voice dataset not found: ${root} has no transcriptions/`);
  }
  const out = path.resolve(ctx.cwd ?? "", outPath);
  if (out === root || out.startsWith(root + path.sep)) {
    return invalid(`refusing to write the export inside the corpus: ${out}`);
  }
  const opts: ExportOptions = { labeledOnly, confirmedCountsAsLabel, requireAudio: ctx.requireAudio, since, until };
  try {
    const stats = writeDatasetExport(root, out, opts);
    return { ok: true, root, out, stats };
  } catch (e) {
    return failed(e instanceof Error ? e.message : String(e));
  }
}

/** Process exit code for a result: 0 ok, 2 invalid request (usage), 1 failed. */
export function exitCodeFor(r: DatasetExportResult): 0 | 1 | 2 {
  return r.ok ? 0 : r.kind === "invalid-request" ? 2 : 1;
}

/**
 * Value of `--name VALUE` or `--name=VALUE` (first occurrence); undefined when
 * absent. A trailing `--name` with no value yields "" so validation rejects it
 * instead of the flag being silently ignored.
 */
export function argValue(argv: readonly string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === name) return argv[i + 1] ?? "";
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return undefined;
}

/**
 * `voicecast --export-dataset=OUT.jsonl [--labeled-only] [--no-confirmed-label]
 * [--since YYYY-MM-DD] [--until YYYY-MM-DD]` → request, or null when the flag is
 * absent. A bare `--export-dataset` yields an empty outPath so the run fails
 * with a clear error instead of silently booting the full app.
 */
export function exportRequestFromArgv(argv: readonly string[]): DatasetExportRequest | null {
  const flag = argv.find((a) => a === "--export-dataset" || a.startsWith("--export-dataset="));
  if (flag === undefined) return null;
  const req: DatasetExportRequest = { outPath: flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : "" };
  if (argv.includes("--labeled-only")) req.labeledOnly = true;
  if (argv.includes("--no-confirmed-label")) req.confirmedCountsAsLabel = false;
  const since = argValue(argv, "--since");
  const until = argValue(argv, "--until");
  if (since !== undefined) req.since = since;
  if (until !== undefined) req.until = until;
  return req;
}

export const CLI_USAGE =
  "usage: export:dataset --out FILE.jsonl [--root DIR] [--labeled-only] [--require-audio]\n" +
  "                      [--no-confirmed-label] [--since YYYY-MM-DD] [--until YYYY-MM-DD]";

/**
 * Standalone CLI (src/main/dataset-export-cli.ts is just the entry). Prints the
 * DatasetExportResult as JSON on stderr; returns the exit code (0 ok, 1 failed,
 * 2 usage / invalid request).
 */
export function runExportCli(argv: readonly string[], env: NodeJS.ProcessEnv, cwd: string): number {
  let root: string | null = null;
  const req: DatasetExportRequest = { outPath: "" };
  let requireAudio = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--root") root = argv[++i] ?? null;
    else if (a === "--out") req.outPath = argv[++i] ?? "";
    else if (a === "--labeled-only") req.labeledOnly = true;
    else if (a === "--require-audio") requireAudio = true;
    else if (a === "--no-confirmed-label") req.confirmedCountsAsLabel = false;
    else if (a === "--since" || a === "--until") i++; // value read by argValue below
    else if (a.startsWith("--since=") || a.startsWith("--until=") || a === "--") continue;
    else {
      console.error(`unknown argument: ${a}\n${CLI_USAGE}`);
      return 2;
    }
  }
  if (!req.outPath) {
    console.error(`--out is required\n${CLI_USAGE}`);
    return 2;
  }
  const since = argValue(argv, "--since");
  const until = argValue(argv, "--until");
  if (since !== undefined) req.since = since;
  if (until !== undefined) req.until = until;
  const result = runDatasetExport(req, { root: root ?? datasetRootFrom(env), cwd, requireAudio });
  console.error(JSON.stringify(result, null, 2));
  if (result.ok === false && result.kind === "invalid-request") console.error(CLI_USAGE);
  return exitCodeFor(result);
}
