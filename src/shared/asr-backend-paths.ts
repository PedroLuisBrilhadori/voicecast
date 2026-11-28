/**
 * Where the vendored ASR backend is installed — PURE path computation (env +
 * platform in, paths out). The supervisor (src/main/asr-host.ts) and the
 * `check:asr` diagnostic both use it, so they can't disagree about the layout
 * scripts/setup-asr-backend.{ps1,sh} installs.
 */
import path from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

const pathFor = (platform: string) => (platform === "win32" ? path.win32 : path.posix);

/** %LOCALAPPDATA% (win) / $XDG_DATA_HOME / ~/.local/share, then voicecast/asr-backend. */
export function asrBackendDirFrom(env: Env, platform: string): string {
  const p = pathFor(platform);
  const base = env.LOCALAPPDATA ?? env.XDG_DATA_HOME ?? p.join(env.HOME ?? env.USERPROFILE ?? "", ".local", "share");
  return p.join(base, "voicecast", "asr-backend");
}

/** The venv interpreter the host spawns. */
export function backendPythonPathFrom(env: Env, platform: string): string {
  const p = pathFor(platform);
  return p.join(
    asrBackendDirFrom(env, platform),
    ".venv",
    platform === "win32" ? p.join("Scripts", "python.exe") : p.join("bin", "python"),
  );
}

/** The source dir put on PYTHONPATH (installed when it has a `voice` package). */
export function backendSrcPathFrom(env: Env, platform: string): string {
  return pathFor(platform).join(asrBackendDirFrom(env, platform), "src");
}
