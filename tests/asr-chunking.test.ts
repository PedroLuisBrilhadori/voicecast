/**
 * Long-audio chunking (src/shared/asr-chunking.ts) — PURE: wav parse/slice,
 * split planner, seam choice + merge, and the orchestration driven by a MOCKED
 * fetch that behaves like a real ASR (it reads which audio it was sent). No
 * electron, no ffmpeg, no network.
 */
import { describe, expect, it, vi } from "vitest";
import type { FetchLike, Transcript } from "../src/shared/asr-adapters";
import {
  chooseSeam,
  mergeChunkTranscripts,
  offsetTranscript,
  parseWav,
  planChunks,
  sliceWav,
  transcribeAudio,
} from "../src/shared/asr-chunking";
import { OPENAI_MAX_UPLOAD_BYTES, resolveAsrProvider } from "../src/shared/asr-provider";

const NOW = new Date("2026-11-28T10:00:00.000Z");

/**
 * PCM wav laid out like ffmpeg writes it (fmt + LIST/INFO + data). Every sample
 * stores its own timestamp in centiseconds, so any slice tells where it came from.
 */
function makeWav(durationS: number, sampleRate = 8000, opts: { dataSize?: number } = {}): Uint8Array {
  const frames = Math.round(durationS * sampleRate);
  const list = new TextEncoder().encode("INFOISFT\x0e\x00\x00\x00Lavf60.16.100\x00");
  const dataLen = frames * 2;
  const out = new Uint8Array(12 + 8 + 16 + 8 + list.length + 8 + dataLen);
  const dv = new DataView(out.buffer);
  const put = (o: number, s: string) => [...s].forEach((c, i) => (out[o + i] = c.charCodeAt(0)));
  put(0, "RIFF");
  dv.setUint32(4, out.length - 8, true);
  put(8, "WAVE");
  put(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  put(36, "LIST");
  dv.setUint32(40, list.length, true);
  out.set(list, 44);
  const d = 44 + list.length;
  put(d, "data");
  dv.setUint32(d + 4, opts.dataSize ?? dataLen, true);
  for (let f = 0; f < frames; f++) dv.setInt16(d + 8 + f * 2, Math.floor((f / sampleRate) * 100), true);
  return out;
}

const firstSampleCs = (wav: Uint8Array) => {
  const info = parseWav(wav)!;
  return new DataView(wav.buffer, wav.byteOffset).getInt16(info.dataOffset, true);
};

describe("parseWav / sliceWav", () => {
  it("walks chunks like ffmpeg's layout (data after LIST, not at byte 44)", () => {
    const wav = makeWav(2);
    const info = parseWav(wav)!;
    expect(info).toMatchObject({ sampleRate: 8000, channels: 1, bitsPerSample: 16, blockAlign: 2, byteRate: 16000 });
    expect(info.dataOffset).toBeGreaterThan(44);
    expect(info.dataBytes).toBe(32000);
    expect(info.durationS).toBe(2);
  });

  it("non-wav / non-PCM → null", () => {
    expect(parseWav(new TextEncoder().encode("OggS not a wav at all"))).toBeNull();
    const float = makeWav(1);
    new DataView(float.buffer).setUint16(20, 3, true); // IEEE float
    expect(parseWav(float)).toBeNull();
  });

  it("streamed wav with a bogus data size is clamped to the bytes present", () => {
    expect(parseWav(makeWav(1, 8000, { dataSize: 0xffffffff }))!.dataBytes).toBe(16000);
  });

  it("slice = exact samples of [start, end) behind a canonical 44-byte header", () => {
    const wav = makeWav(5);
    const piece = sliceWav(wav, parseWav(wav)!, 1.5, 3.25);
    const info = parseWav(piece)!;
    expect(info.dataOffset).toBe(44);
    expect(info.durationS).toBe(1.75);
    expect(firstSampleCs(piece)).toBe(150);
    expect(piece.length).toBe(44 + 1.75 * 16000);
  });

  it("slice clamps to the audio bounds", () => {
    const wav = makeWav(2);
    expect(parseWav(sliceWav(wav, parseWav(wav)!, -1, 99))!.durationS).toBe(2);
    expect(parseWav(sliceWav(wav, parseWav(wav)!, 5, 6))!.dataBytes).toBe(0);
  });
});

describe("planChunks", () => {
  it("fits (or no cap, or no duration) → one window, i.e. no chunking", () => {
    expect(planChunks({ durationS: 600, sizeBytes: 19_200_078, maxBytes: OPENAI_MAX_UPLOAD_BYTES })).toEqual([
      { index: 0, startS: 0, endS: 600 },
    ]);
    expect(planChunks({ durationS: 7200, sizeBytes: 230_400_078, maxBytes: null })).toHaveLength(1);
    expect(planChunks({ durationS: 0, sizeBytes: 99, maxBytes: 10 })).toHaveLength(1);
  });

  it("1 h of 16 kHz mono wav vs the OpenAI cap → equal, overlapping windows that each fit", () => {
    const D = 3600;
    const size = 78 + D * 32000; // 115.2 MB
    const w = planChunks({ durationS: D, sizeBytes: size, maxBytes: OPENAI_MAX_UPLOAD_BYTES });
    expect(w).toHaveLength(5);
    expect(w[0]!.startS).toBe(0);
    expect(w.at(-1)!.endS).toBe(D);
    const lens = w.map((x) => x.endS - x.startS);
    for (const l of lens) expect(l).toBeCloseTo(lens[0]!, 6); // equal: no tiny tail
    for (let i = 1; i < w.length; i++) expect(w[i - 1]!.endS - w[i]!.startS).toBeCloseTo(6, 6); // 6 s overlap
    for (const l of lens) expect(44 + Math.ceil(l * 16000) * 2).toBeLessThanOrEqual(OPENAI_MAX_UPLOAD_BYTES);
  });

  it("just over the cap → two windows, not one big + one sliver", () => {
    const w = planChunks({ durationS: 760, sizeBytes: 78 + 760 * 32000, maxBytes: OPENAI_MAX_UPLOAD_BYTES });
    expect(w).toHaveLength(2);
    expect(w[0]!.endS - w[0]!.startS).toBeCloseTo(383, 6);
  });

  it("every slice fits the cap even where a window is as long as allowed (sweep across the 2→3 chunk boundary)", () => {
    // slice size exactly as sliceWav computes it: 44-byte header + whole frames
    const sliceBytes = (a: number, b: number) => 44 + (Math.ceil(b * 16000) - Math.floor(a * 16000)) * 2;
    let worst = 0;
    let checked = 0;
    for (let D = 1493.5; D < 1494.0; D += 0.0001) { // n goes 2 → 3 at ≈ 1493.93 s
      const w = planChunks({ durationS: D, sizeBytes: 78 + Math.round(D * 16000) * 2, maxBytes: OPENAI_MAX_UPLOAD_BYTES });
      for (const x of w) worst = Math.max(worst, sliceBytes(x.startS, x.endS));
      checked++;
    }
    expect(checked).toBeGreaterThan(5000);
    expect(worst).toBeLessThanOrEqual(OPENAI_MAX_UPLOAD_BYTES);
    expect(worst).toBeGreaterThan(OPENAI_MAX_UPLOAD_BYTES - 2048); // really probed the edge
  });

  it("cap too small for the overlap → throws instead of looping", () => {
    expect(() => planChunks({ durationS: 100, sizeBytes: 1_000_000, maxBytes: 60_000, overlapS: 6 })).toThrow(
      /upload cap too small/,
    );
  });
});

describe("chooseSeam", () => {
  const seg = (start: number, end: number) => ({ start, end, text: "x" });
  const word = (start: number, end: number) => ({ w: "x", start, end, p: 1 });

  it("prefers prev's segment boundary in the inner half, nearest the middle", () => {
    const c = chooseSeam({ words: [], segments: [seg(90, 100.6), seg(100.6, 101.9), seg(101.9, 106)] }, 100, 104);
    expect(c).toBe(101.9); // 100.6 is in the outer quarter; 101.9 is inner and nearest 102
  });

  it("else the widest pause between prev's words (inner half only)", () => {
    const words = [word(100, 100.9), word(101, 101.4), word(102.1, 102.5), word(102.6, 103), word(103.9, 104)];
    // widest gap 103.0→103.9 is in the outer quarter; the inner widest is 101.4→102.1
    expect(chooseSeam({ words, segments: [seg(90, 104)] }, 100, 104)).toBeCloseTo(101.75, 6);
  });

  it("else the middle of the overlap", () => {
    expect(chooseSeam({ words: [], segments: [] }, 100, 104)).toBe(102);
  });
});

describe("mergeChunkTranscripts", () => {
  const T = (p: Partial<Transcript>): Transcript => ({
    text: "", language: "pt", words: [], segments: [], model: "whisper-1",
    transcribedAt: "x", wordConfidence: "segment", ...p,
  });

  it("offsets each chunk by its window start", () => {
    const t = offsetTranscript(T({ words: [{ w: "a", start: 1, end: 1.5, p: 1 }], segments: [{ start: 1, end: 2, text: "a" }] }), 750.005);
    expect(t.words[0]).toMatchObject({ start: 751.01, end: 751.51 });
    expect(t.segments[0]).toMatchObject({ start: 751.01, end: 752.01 });
  });

  it("a word both chunks kept with slightly different timings survives once", () => {
    const a = T({ words: [{ w: "bom", start: 8.0, end: 8.4, p: 1 }, { w: "dia", start: 8.95, end: 9.3, p: 1 }] });
    // chunk 2 starts at 6 (overlap 6–10, seam = widest inner gap 8.4→8.95 ≈ 8.675)
    const b = T({ words: [{ w: "Dia,", start: 2.6, end: 2.7, p: 1 }, { w: "tudo", start: 3.5, end: 3.9, p: 1 }] });
    const m = mergeChunkTranscripts(
      [
        { window: { index: 0, startS: 0, endS: 10 }, transcript: a },
        { window: { index: 1, startS: 6, endS: 16 }, transcript: b },
      ],
      NOW,
    );
    // a pure time rule LOSES "dia": a's copy (mid 9.125) is after the seam, b's (mid 8.65) before it.
    // Resuming b at the word a was cut before (same text, within 1 s) keeps it exactly once.
    expect(m.words.map((w) => w.w)).toEqual(["bom", "Dia,", "tudo"]);
  });

  it("junction check removes a duplicate the seam rule alone would keep", () => {
    // a has nothing after the seam (8.0, the overlap middle) → no anchor → time rule; a keeps its
    // "casa" (mid 7.7) and b's copy (mid 8.15) is after the seam too — only the junction check catches it
    const a = T({ words: [{ w: "casa", start: 7.5, end: 7.9, p: 1 }] });
    const b = T({ words: [{ w: "casa", start: 2.0, end: 2.3, p: 1 }, { w: "nova", start: 2.5, end: 2.9, p: 1 }] });
    const m = mergeChunkTranscripts(
      [
        { window: { index: 0, startS: 0, endS: 10 }, transcript: a },
        { window: { index: 1, startS: 6, endS: 16 }, transcript: b },
      ],
      NOW,
    );
    expect(m.words.map((w) => [w.w, w.start])).toEqual([["casa", 7.5], ["nova", 8.5]]);
  });

  it("no timings at all (json-only): the overlapping text is removed once", () => {
    const m = mergeChunkTranscripts(
      [
        { window: { index: 0, startS: 0, endS: 10 }, transcript: T({ text: "um dois três quatro cinco" }) },
        { window: { index: 1, startS: 6, endS: 16 }, transcript: T({ text: "Quatro, cinco seis sete" }) },
      ],
      NOW,
    );
    expect(m.text).toBe("um dois três quatro cinco seis sete");
  });

  it("language = majority of chunks; model/wordConfidence carried; transcribedAt = merge time", () => {
    const w = (i: number) => ({ index: i, startS: i * 8, endS: i * 8 + 10 });
    const m = mergeChunkTranscripts(
      [
        { window: w(0), transcript: T({ language: "en" }) },
        { window: w(1), transcript: T({ language: "pt" }) },
        { window: w(2), transcript: T({ language: "pt" }) },
      ],
      NOW,
    );
    expect(m).toMatchObject({ language: "pt", model: "whisper-1", wordConfidence: "segment", transcribedAt: NOW.toISOString() });
  });
});

// ── end-to-end with a simulated ASR behind a mocked fetch ──────────────

/** The "truth": 4 sentences, 0.4 s words every 0.5 s, pauses between sentences. */
function script() {
  const words: { w: string; start: number; end: number }[] = [];
  const segments: { start: number; end: number; text: string }[] = [];
  let t = 0.2;
  let n = 0;
  for (const k of [11, 9, 8, 9]) {
    const first = words.length;
    for (let j = 0; j < k; j++) {
      words.push({ w: `w${++n}`, start: +t.toFixed(2), end: +(t + 0.4).toFixed(2) });
      t += 0.5;
    }
    const ws = words.slice(first);
    segments.push({ start: ws[0]!.start, end: ws.at(-1)!.end, text: ws.map((w) => w.w).join(" ") });
    t += 0.4;
  }
  return { words, segments };
}

/**
 * Fake OpenAI endpoint: reads the uploaded wav to learn which audio it got,
 * answers verbose_json for the script words inside it (chunk-relative times),
 * and MANGLES words cut by the chunk edges ("frag"), like whisper does.
 */
function simulatedOpenAi(truth = script()) {
  const uploads: { filename: string; bytes: number; startS: number; endS: number; form: FormData }[] = [];
  const fetch: FetchLike = vi.fn(async (_url: string, init?: RequestInit) => {
    const form = init!.body as FormData;
    const file = form.get("file") as File;
    const wav = new Uint8Array(await file.arrayBuffer());
    const info = parseWav(wav)!;
    const s0 = firstSampleCs(wav) / 100;
    const s1 = s0 + info.durationS;
    uploads.push({ filename: file.name, bytes: wav.length, startS: s0, endS: s1, form });
    const rel = (x: number) => +(x - s0).toFixed(2);
    const words = truth.words
      .filter((w) => w.end > s0 && w.start < s1)
      .map((w) =>
        w.start >= s0 && w.end <= s1
          ? { word: w.w, start: rel(w.start), end: rel(w.end) }
          : { word: "frag", start: rel(Math.max(w.start, s0)), end: rel(Math.min(w.end, s1)) },
      );
    const segments = truth.segments
      .map((s) => words.filter((w) => w.start + s0 >= s.start - 0.01 && w.end + s0 <= s.end + 0.01))
      .filter((ws) => ws.length)
      .map((ws) => ({ start: ws[0]!.start, end: ws.at(-1)!.end, text: ` ${ws.map((w) => w.word).join(" ")}`, avg_logprob: -0.1 }));
    return Response.json({ task: "transcribe", language: "portuguese", duration: info.durationS, text: segments.map((s) => s.text).join(""), segments, words });
  });
  return { fetch, uploads, truth };
}

const openai = (cap: number | null) => ({
  ...resolveAsrProvider({}, { VOICECAST_ASR_URLS: "oa|https://oa.example/v1", VOICECAST_ASR_API: "openai", VOICECAST_ASR_KEY: "k" }),
  maxUploadBytes: cap,
});

describe("transcribeAudio — chunk, transcribe, stitch (mocked fetch)", () => {
  it("over the cap: equal overlapping chunks, each ≤ cap, stitched back to exactly the spoken script", async () => {
    const { fetch, uploads, truth } = simulatedOpenAi();
    const wav = makeWav(20); // 320 KB
    const t = await transcribeAudio(openai(120_000), { bytes: wav, filename: "session.wav" }, { fetch, now: () => NOW }, { overlapS: 2 });

    expect(uploads.map((u) => u.filename)).toEqual([
      "session-part1of4.wav", "session-part2of4.wav", "session-part3of4.wav", "session-part4of4.wav",
    ]);
    expect(uploads.map((u) => [u.startS, u.endS])).toEqual([[0, 6.5], [4.5, 11], [9, 15.5], [13.5, 20]]);
    for (const u of uploads) {
      expect(u.bytes).toBeLessThanOrEqual(120_000);
      expect(u.form.get("response_format")).toBe("verbose_json");
    }
    // the chunk edges really did cut words (the test would be vacuous otherwise)…
    expect(uploads.length).toBe(4);
    // …yet the merge has every word once, no "frag", absolute times
    expect(t.words.map((w) => [w.w, w.start, w.end])).toEqual(truth.words.map((w) => [w.w, w.start, w.end]));
    expect(t.segments.map((s) => [s.start, s.end, s.text])).toEqual(truth.segments.map((s) => [s.start, s.end, s.text]));
    expect(t.text).toBe(truth.segments.map((s) => s.text).join(" "));
    expect(t).toMatchObject({ language: "pt", model: "whisper-1", wordConfidence: "segment", transcribedAt: NOW.toISOString() });
  });

  it("the simulated ASR really mangles edge words (sanity check of the test itself)", async () => {
    const { fetch } = simulatedOpenAi();
    const wav = makeWav(20);
    const info = parseWav(wav)!;
    const r = await fetch("x", { body: (() => { const f = new FormData(); f.append("file", new Blob([sliceWav(wav, info, 4.5, 11)]), "p.wav"); return f; })() });
    const j = (await r.json()) as { words: { word: string }[] };
    expect(j.words[0]!.word).toBe("frag"); // the 4.2–4.6 word is cut at 4.5
  });

  it("under the cap: exactly one request with the original file — the pre-chunking path", async () => {
    const { fetch, uploads } = simulatedOpenAi();
    const wav = makeWav(20);
    await transcribeAudio(openai(wav.length), { bytes: wav, filename: "session.wav" }, { fetch, now: () => NOW });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ filename: "session.wav", bytes: wav.length });
  });

  it("voicecast (no cap) never chunks, whatever the size", async () => {
    const sent: File[] = [];
    const fetch: FetchLike = vi.fn(async (_u: string, i?: RequestInit) => {
      sent.push((i!.body as FormData).get("file") as File);
      return Response.json({ text: "ok", words: [], segments: [] });
    });
    const cfg = resolveAsrProvider({}, {});
    expect(cfg.maxUploadBytes).toBeNull();
    const wav = makeWav(60);
    await transcribeAudio(cfg, { bytes: wav, filename: "s.wav" }, { fetch });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.name).toBe("s.wav"); // the original file, untouched — not a 1-part "chunk"
    expect(Buffer.from(await sent[0]!.arrayBuffer()).equals(Buffer.from(wav))).toBe(true);
  });

  it("the default OpenAI cap is resolved from the api", () => {
    expect(openai(null).maxUploadBytes).toBeNull(); // (overridden here)
    expect(resolveAsrProvider({}, { VOICECAST_ASR_URLS: "https://x", VOICECAST_ASR_API: "openai" }).maxUploadBytes).toBe(
      OPENAI_MAX_UPLOAD_BYTES,
    );
  });

  it("a failing chunk fails the whole transcription (no transcript with a hole)", async () => {
    const { fetch: ok } = simulatedOpenAi();
    const part2: number[] = [];
    const fetch: FetchLike = vi.fn(async (u: string, i?: RequestInit) => {
      const name = ((i!.body as FormData).get("file") as File).name;
      if (!name.includes("part2of4")) return ok(u, i);
      part2.push(1);
      return new Response(JSON.stringify({ error: { message: "server overloaded" } }), { status: 503 });
    });
    const waits: number[] = [];
    await expect(
      transcribeAudio(openai(120_000), { bytes: makeWav(20), filename: "s.wav" }, { fetch, sleep: async (ms) => void waits.push(ms) }, { overlapS: 2 }),
    ).rejects.toThrow(
      /chunk 2\/4 \(4\.5–11\.0s\) failed: ASR unavailable \(HTTP 503 from oa: server overloaded \(after 3 attempts\)\)/,
    );
    // chunks run in parallel now (asr-scheduler.test.ts covers the scheduling itself): chunk 2 still
    // gets its 3 attempts with the 5 s / 10 s backoff, and its failure is the one reported
    expect(part2).toHaveLength(3);
    expect(waits).toEqual([5_000, 10_000]);
  });

  it("over the cap but not PCM wav → clear refusal, nothing uploaded", async () => {
    const fetch: FetchLike = vi.fn();
    const webm = new Uint8Array(200_000);
    await expect(
      transcribeAudio(openai(120_000), { bytes: webm, filename: "a.webm" }, { fetch }),
    ).rejects.toThrow(/over the 0\.1 MB upload cap of the openai api, and isn't PCM wav/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refused config still refuses before anything else", async () => {
    const fetch: FetchLike = vi.fn();
    const cfg = resolveAsrProvider({}, { VOICECAST_ASR_PROVIDER: "external" });
    await expect(transcribeAudio(cfg, { bytes: makeWav(1), filename: "s.wav" }, { fetch })).rejects.toThrow(/ASR refused/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
