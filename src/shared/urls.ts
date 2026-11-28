/**
 * voicecast:// URLs — the renderer identifies media by (dir, name) / dataset id
 * and NEVER receives absolute filesystem paths; the main process resolves them
 * via the protocol handler (src/main/voicecast-protocol.ts). Pure — testable
 * on any OS.
 */

export type VoicecastResource =
  | { kind: "session-media"; dir: string; name: string }
  | { kind: "session-thumb"; dir: string; name: string }
  | { kind: "dataset-wav"; id: string };

export function sessionMediaUrl(dir: string, name: string): string {
  return `voicecast://session/${encodeURIComponent(dir)}/${encodeURIComponent(name)}/media`;
}

export function sessionThumbUrl(dir: string, name: string): string {
  return `voicecast://session/${encodeURIComponent(dir)}/${encodeURIComponent(name)}/thumb`;
}

export function datasetWavUrl(id: string): string {
  return `voicecast://dataset/${encodeURIComponent(id)}/wav`;
}

/** URL → resource descriptor (null for anything outside the scheme). */
export function parseVoicecastUrl(input: string | URL): VoicecastResource | null {
  let url: URL;
  try {
    url = input instanceof URL ? input : new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "voicecast:") return null;
  const parts = url.pathname
    .replace(/^\//, "")
    .split("/")
    .map((s) => decodeURIComponent(s));
  if (url.host === "session" && parts.length === 3) {
    const [dir, name, tail] = parts;
    if (tail === "media") return { kind: "session-media", dir, name };
    if (tail === "thumb") return { kind: "session-thumb", dir, name };
  }
  if (url.host === "dataset" && parts.length === 2 && parts[1] === "wav") {
    return { kind: "dataset-wav", id: parts[0] };
  }
  return null;
}
