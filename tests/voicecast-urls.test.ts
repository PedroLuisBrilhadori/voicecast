import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  datasetWavUrl,
  parseVoicecastUrl,
  sessionMediaUrl,
  sessionThumbUrl,
} from "../src/shared/urls";
import { resolveVoicecastResource, type VoicecastDeps } from "../src/main/voicecast-protocol";

describe("voicecast:// builders", () => {
  it("builds session and dataset urls", () => {
    expect(sessionMediaUrl("2026-11-27", "1432-6f1d3072")).toBe(
      "voicecast://session/2026-11-27/1432-6f1d3072/media",
    );
    expect(sessionThumbUrl("2026-11-27", "1432-6f1d3072")).toBe(
      "voicecast://session/2026-11-27/1432-6f1d3072/thumb",
    );
    expect(datasetWavUrl("010000-aaaaaaaa")).toBe("voicecast://dataset/010000-aaaaaaaa/wav");
  });

  it("encodes unsafe chars in the segments", () => {
    const u = sessionMediaUrl("a b", "x/y");
    expect(u).toContain("a%20b");
    expect(u).toContain("x%2Fy");
  });
});

describe("parseVoicecastUrl", () => {
  it("roundtrips the builders", () => {
    expect(parseVoicecastUrl(sessionMediaUrl("2026-11-27", "1432-6f1d3072"))).toEqual({
      kind: "session-media",
      dir: "2026-11-27",
      name: "1432-6f1d3072",
    });
    expect(parseVoicecastUrl(sessionThumbUrl("2026-11-27", "1432-6f1d3072"))).toEqual({
      kind: "session-thumb",
      dir: "2026-11-27",
      name: "1432-6f1d3072",
    });
    expect(parseVoicecastUrl(datasetWavUrl("010000-aaaaaaaa"))).toEqual({
      kind: "dataset-wav",
      id: "010000-aaaaaaaa",
    });
  });

  it("rejects foreign urls and malformed tails", () => {
    expect(parseVoicecastUrl("file:///etc/passwd")).toBeNull();
    expect(parseVoicecastUrl("https://session/x/y/media")).toBeNull();
    expect(parseVoicecastUrl("voicecast://session/x/y")).toBeNull(); // missing tail
    expect(parseVoicecastUrl("voicecast://session/x/y/other")).toBeNull(); // unknown tail
    expect(parseVoicecastUrl("voicecast://dataset/x")).toBeNull(); // missing /wav
    expect(parseVoicecastUrl("não é url")).toBeNull();
  });
});

describe("resolveVoicecastResource", () => {
  const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "vc-proto-"));
  const deps = (sessionRoot: string, wav: string | null = null): VoicecastDeps => ({
    sessionDir: () => sessionRoot,
    datasetWav: () => wav,
  });

  it("serves session.mp4, falling back to audio.webm", () => {
    const dir = tmpRoot();
    expect(resolveVoicecastResource(sessionMediaUrl("d", "n"), deps(dir))).toBeNull();
    fs.writeFileSync(path.join(dir, "audio.webm"), "a");
    expect(resolveVoicecastResource(sessionMediaUrl("d", "n"), deps(dir))).toBe(
      path.join(dir, "audio.webm"),
    );
    fs.writeFileSync(path.join(dir, "session.mp4"), "v");
    expect(resolveVoicecastResource(sessionMediaUrl("d", "n"), deps(dir))).toBe(
      path.join(dir, "session.mp4"),
    );
  });

  it("serves the thumb only when it exists", () => {
    const dir = tmpRoot();
    expect(resolveVoicecastResource(sessionThumbUrl("d", "n"), deps(dir))).toBeNull();
    fs.mkdirSync(path.join(dir, "thumbs"));
    fs.writeFileSync(path.join(dir, "thumbs", "session.png"), "png");
    expect(resolveVoicecastResource(sessionThumbUrl("d", "n"), deps(dir))).toBe(
      path.join(dir, "thumbs", "session.png"),
    );
  });

  it("serves the dataset wav via deps", () => {
    const dir = tmpRoot();
    expect(resolveVoicecastResource(datasetWavUrl("x"), deps(dir, "/tmp/w.wav"))).toBe("/tmp/w.wav");
    expect(resolveVoicecastResource(datasetWavUrl("x"), deps(dir, null))).toBeNull();
  });

  it("refuses traversal (encoded separators, dot segments)", () => {
    const dir = tmpRoot();
    expect(resolveVoicecastResource("voicecast://session/..%2F..%2Fetc/n/media", deps(dir))).toBeNull();
    expect(resolveVoicecastResource("voicecast://session/../..//n/media", deps(dir))).toBeNull();
    expect(resolveVoicecastResource("voicecast://session/d/./media", deps(dir))).toBeNull();
    expect(resolveVoicecastResource("voicecast://dataset/..%2Fsecret/wav", deps(dir))).toBeNull();
  });
});
