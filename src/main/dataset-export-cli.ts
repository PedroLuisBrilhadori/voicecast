/**
 * CLI entry: corpus → training JSONL, no app/electron needed.
 *
 *   pnpm run export:dataset -- --out train.jsonl [--root DIR] [--labeled-only]
 *       [--require-audio] [--no-confirmed-label] [--since YYYY-MM-DD] [--until YYYY-MM-DD]
 *
 * --root defaults to VOICECAST_DATASET_DIR / %LOCALAPPDATA%\voice-dictation\datasets.
 * All parsing/validation lives in runExportCli → runDatasetExport (shared with
 * the IPC channel and `voicecast --export-dataset=`). Exit 0 ok / 1 failed / 2 usage.
 */
import { runExportCli } from "./dataset-export";

process.exitCode = runExportCli(process.argv.slice(2), process.env, process.cwd());
