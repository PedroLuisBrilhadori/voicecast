/**
 * Persistent app settings (settings.json in appDataDir) — PURE module
 * (fs only, no electron), testable in vitest. The side with effects (real
 * path, IPC) lives in src/main/asr-host.ts and index.ts.
 *
 * Known keys:
 * - `asrHost` (boolean, default true): toggles the local transcription model
 *   (the ASR host). Env VOICECAST_ASR_HOST=0 overrides settings.
 * - `asrProvider` ("local" | "external", default "local"), `asrApi`
 *   ("voicecast" | "openai", external only — the endpoints' HTTP shape), `asrUrls`
 *   (external endpoints, `url` or `name|url`), `asrModel`, `asrLanguage`
 *   (ISO code/name/locale or "auto"; unset = each backend's default), `asrApiKey`
 *   (bearer key for external; stored in plain text like the rest of this
 *   file — prefer env VOICECAST_ASR_KEY on shared machines). Resolution and
 *   env precedence live in src/shared/asr-provider.ts (env wins per field).
 */
import fs from "node:fs";

export interface AppSettings {
  asrHost?: boolean;
  /** Kept as string: an unknown value must reach resolveAsrProvider to be refused. */
  asrProvider?: string;
  /** Kept as string for the same reason as asrProvider. */
  asrApi?: string;
  asrUrls?: string[];
  asrModel?: string;
  asrApiKey?: string;
  asrLanguage?: string;
}

export function settingsFile(dir: string): string {
  return `${dir}/settings.json`;
}

/** Fail-soft read: missing or corrupted file → {} (defaults apply). */
export function readSettings(dir: string): AppSettings {
  try {
    const raw = fs.readFileSync(settingsFile(dir), "utf-8");
    const j = JSON.parse(raw) as unknown;
    return j && typeof j === "object" && !Array.isArray(j) ? (j as AppSettings) : {};
  } catch {
    return {};
  }
}

/** Merge + atomic write (tmp+rename) — never truncates the existing file. */
export function writeSettings(dir: string, patch: AppSettings): AppSettings {
  const merged = { ...readSettings(dir), ...patch };
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${settingsFile(dir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, "utf-8");
  fs.renameSync(tmp, settingsFile(dir));
  return merged;
}
