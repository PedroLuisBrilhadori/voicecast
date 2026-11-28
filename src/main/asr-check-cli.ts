/**
 * CLI entry: ASR setup diagnostic, no app/electron/network needed.
 *
 *   pnpm run check:asr -- [FILE] [--json] [--duration S] [--price-per-min USD] [--settings-dir DIR]
 *
 * Prints the resolved provider/api/endpoints/model/language, whether we host,
 * warnings, and for FILE the uploads (chunks) and a rough cost. All logic lives
 * in src/shared/asr-check.ts (shared with `voicecast --check-asr`).
 * Exit 0 ok (warnings allowed) / 1 refused config, invalid settings.json or
 * unanalyzable audio / 2 usage.
 */
import os from "node:os";
import { nodeCheckIo, runAsrCheck } from "./asr-check";

void runAsrCheck(
  process.argv.slice(2),
  { env: process.env, platform: process.platform, home: os.homedir(), cwd: process.cwd() },
  nodeCheckIo(),
).then((code) => {
  process.exitCode = code;
});
