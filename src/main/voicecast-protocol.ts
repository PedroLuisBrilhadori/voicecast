/**
 * voicecast:// resolver — maps resource URLs (src/shared/urls.ts) to files on
 * disk. Electron-free: deps are injected (index.ts binds sessionDirs /
 * datasetWavPath and serves via net.fetch), so resolution is unit-testable.
 */
import fs from "node:fs";
import path from "node:path";
import { parseVoicecastUrl } from "../shared/urls";

export interface VoicecastDeps {
  /** Session dir root (main binds sessionDirs(dir, name).root). */
  sessionDir(dir: string, name: string): string;
  /** Dataset wav path or null when missing (main binds datasetWavPath). */
  datasetWav(id: string): string | null;
}

/** dir/name/id are house-generated (YYYY-MM-DD · hhmm-hash8): word chars and
 *  hyphen only. Anything else — separators, dots, traversal — is not served. */
const SAFE_SEG = /^[\w-]{1,128}$/;

export function resolveVoicecastResource(url: string, deps: VoicecastDeps): string | null {
  const res = parseVoicecastUrl(url);
  if (!res) return null;
  if (res.kind === "dataset-wav") {
    return SAFE_SEG.test(res.id) ? deps.datasetWav(res.id) : null;
  }
  if (!SAFE_SEG.test(res.dir) || !SAFE_SEG.test(res.name)) return null;
  const root = deps.sessionDir(res.dir, res.name);
  const firstExisting = (rels: string[]) => {
    for (const rel of rels) {
      const abs = path.join(root, rel);
      if (fs.existsSync(abs)) return abs;
    }
    return null;
  };
  return res.kind === "session-media"
    ? firstExisting(["session.mp4", "audio.webm"])
    : firstExisting([path.join("thumbs", "session.png")]);
}
