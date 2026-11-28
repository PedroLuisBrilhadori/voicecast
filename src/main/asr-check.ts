/**
 * Thin runner for the ASR diagnostic (`pnpm run check:asr`, `voicecast
 * --check-asr`). ALL decisions live in the pure src/shared/asr-check.ts; this
 * file only reads: settings.json, the backend install, the audio file's
 * header (or asks ffmpeg for its duration). No electron, no network — every
 * I/O goes through CheckIo so tests inject fakes.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { backendPythonPathFrom, backendSrcPathFrom, asrBackendDirFrom } from "../shared/asr-backend-paths";
import {
  CHECK_USAGE,
  buildAsrCheckReport,
  defaultAppDataDir,
  exitCodeForCheck,
  formatAsrCheckReport,
  interpretSettingsText,
  parseCheckArgs,
  parseFfmpegDuration,
  wavDurationFromHead,
  type SettingsRead,
} from "../shared/asr-check";
import { resolveAsrProvider } from "../shared/asr-provider";
import { settingsFile } from "../shared/settings";
import { resolveFfmpeg } from "./ffmpeg";

export interface CheckIo {
  /** File text, or null when it doesn't exist (other errors throw). */
  readText(p: string): string | null;
  exists(p: string): boolean;
  /** First `n` bytes + total size, or null when unreadable. */
  readHead(p: string, n: number): { head: Uint8Array; size: number } | null;
  /** Media duration via ffmpeg; null when ffmpeg is missing or can't read it. */
  probeDuration(p: string): Promise<number | null>;
  out(s: string): void;
  err(s: string): void;
}

export interface CheckContext {
  env: Readonly<Record<string, string | undefined>>;
  platform: string;
  home: string;
  cwd: string;
  /** The app passes its real appDataDir(); the CLI derives it. */
  settingsDir?: string;
}

export async function runAsrCheck(argv: readonly string[], ctx: CheckContext, io: CheckIo): Promise<number> {
  const args = parseCheckArgs(argv);
  if ("usageError" in args) {
    io.err(`${args.usageError}\n${CHECK_USAGE}`);
    return 2;
  }
  if (args.help) {
    io.out(CHECK_USAGE);
    return 0;
  }

  const settingsDir = args.settingsDir
    ? path.resolve(ctx.cwd, args.settingsDir)
    : (ctx.settingsDir ?? defaultAppDataDir(ctx.env, ctx.platform, ctx.home));
  const settingsPath = settingsFile(settingsDir);
  let settingsRead: SettingsRead;
  try {
    settingsRead = interpretSettingsText(io.readText(settingsPath));
  } catch (e) {
    settingsRead = { status: "invalid", problem: `unreadable (${e instanceof Error ? e.message : String(e)})` };
  }

  // backend install only matters for the local provider
  const cfg = resolveAsrProvider(settingsRead.status === "found" ? settingsRead.settings : {}, ctx.env);
  const backend =
    cfg.provider === "local"
      ? {
          dir: asrBackendDirFrom(ctx.env, ctx.platform),
          installed:
            io.exists(backendPythonPathFrom(ctx.env, ctx.platform)) &&
            io.exists(path.join(backendSrcPathFrom(ctx.env, ctx.platform), "voice")),
        }
      : null;

  let audio: { path: string; durationS: number | null; error?: string } | undefined;
  if (args.file !== undefined) {
    const file = path.resolve(ctx.cwd, args.file);
    if (!io.exists(file)) {
      io.err(`audio file not found: ${file}\n${CHECK_USAGE}`);
      return 2;
    }
    let durationS: number | null = args.durationS ?? null;
    if (durationS === null) {
      const h = io.readHead(file, 64 * 1024);
      durationS = h ? wavDurationFromHead(h.head, h.size) : null;
    }
    if (durationS === null) durationS = await io.probeDuration(file);
    audio = {
      path: file,
      durationS,
      error:
        durationS === null
          ? "couldn't determine the duration (not a PCM wav, and ffmpeg is missing or can't read it) — pass --duration SECONDS"
          : undefined,
    };
  }

  const report = buildAsrCheckReport({
    env: ctx.env,
    settingsPath,
    settingsRead,
    backend,
    audio,
    pricePerMinUsd: args.pricePerMinUsd,
  });
  io.out(args.json ? JSON.stringify(report, null, 2) : formatAsrCheckReport(report));
  return exitCodeForCheck(report);
}

/** Real I/O (node only). */
export function nodeCheckIo(): CheckIo {
  return {
    readText: (p) => {
      try {
        return fs.readFileSync(p, "utf-8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
    exists: (p) => fs.existsSync(p),
    readHead: (p, n) => {
      try {
        const fd = fs.openSync(p, "r");
        try {
          const head = Buffer.alloc(n);
          const got = fs.readSync(fd, head, 0, n, 0);
          return { head: new Uint8Array(head.buffer, head.byteOffset, got), size: fs.fstatSync(fd).size };
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return null;
      }
    },
    probeDuration: async (p) => {
      try {
        const ff = await resolveFfmpeg();
        if (ff.isWsl) return null; // path translation not worth it here: use --duration
        const stderr = await new Promise<string>((res) =>
          // `ffmpeg -i FILE` with no output exits 1 but prints the container info
          execFile(ff.cmd, ["-hide_banner", "-i", p], { timeout: 20_000 }, (_e, _out, errOut) => res(String(errOut))),
        );
        return parseFfmpegDuration(stderr);
      } catch {
        return null;
      }
    },
    out: (s) => console.log(s),
    err: (s) => console.error(s),
  };
}
