/**
 * Long-audio chunking — PURE. When an upload exceeds the resolved api's cap
 * (`cfg.maxUploadBytes`: openai 24 MB ≈ 12.5 min of 16 kHz mono wav; voicecast
 * has none, so our service always gets the whole file), the audio is split into
 * overlapping windows, each window is transcribed (transcribeWith, injected
 * fetch), and the pieces are stitched back into ONE Transcript.
 *
 * Design:
 * - Windows OVERLAP (default 6 s) and are EQUAL length: a fixed cut would slice
 *   through a word that neither chunk can then recover, and whisper is least
 *   reliable at clip edges; equal lengths avoid a tiny trailing chunk (whisper
 *   hallucinates on very short clips).
 * - Cutting is byte arithmetic on PCM wav (what asr.ts always produces via
 *   ffmpeg): sample-exact, no extra processes, fully testable. Over-cap audio
 *   that isn't PCM wav is refused with a clear error rather than uploaded to 413.
 * - Merge: every chunk's times are shifted by its window start; at each seam a
 *   cut point is chosen INSIDE the overlap, away from both chunks' edges, at a
 *   natural break of the earlier chunk (its segment boundary nearest the middle
 *   of the overlap, else its widest word gap, else the middle). The earlier
 *   chunk keeps the words before its cut; the later chunk RESUMES AT THE SAME
 *   WORD the earlier one cut before (matched by text within ±1 s — timings of
 *   the same word differ between chunks, so a pure time rule can drop it on
 *   both sides), falling back to the time rule when no match exists. Segments
 *   use the midpoint rule. A final junction check drops a word/segment both
 *   sides still kept (same text, same time).
 *   With no timings at all (json-only bodies) the text overlap is removed by
 *   matching the longest word suffix/prefix.
 * - Any failing chunk fails the whole transcription: a transcript with a silent
 *   hole is worse than a retryable failure.
 */
import {
  observeSafe,
  transcribeWith,
  type AsrAudio,
  type AsrDeps,
  type AsrSegment,
  type AsrWord,
  type Transcript,
} from "./asr-adapters";
import type { AsrProviderConfig } from "./asr-provider";
import { runChunksInParallel } from "./asr-scheduler";

export const DEFAULT_OVERLAP_S = 6;

// ── wav (PCM) ──────────────────────────────────────────────────

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  blockAlign: number;
  byteRate: number;
  dataOffset: number;
  dataBytes: number;
  durationS: number;
}

/** Parses a PCM RIFF/WAVE header, walking chunks (ffmpeg writes a LIST chunk
 *  before `data`). null = not PCM wav. `totalBytes`: the full file size when
 *  `bytes` is only its head (a diagnostic reading just the header). */
export function parseWav(bytes: Uint8Array, totalBytes = bytes.length): WavInfo | null {
  if (bytes.length < 12) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(bytes[o]!, bytes[o + 1]!, bytes[o + 2]!, bytes[o + 3]!);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let fmt: Omit<WavInfo, "dataOffset" | "dataBytes" | "durationS"> | null = null;
  let off = 12;
  while (off + 8 <= bytes.length) {
    const id = tag(off);
    const size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (id === "fmt " && size >= 16 && body + 16 <= bytes.length) {
      const format = dv.getUint16(body, true);
      if (format !== 1 && format !== 0xfffe) return null; // PCM (or extensible)
      fmt = {
        channels: dv.getUint16(body + 2, true),
        sampleRate: dv.getUint32(body + 4, true),
        byteRate: dv.getUint32(body + 8, true),
        blockAlign: dv.getUint16(body + 12, true),
        bitsPerSample: dv.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      if (!fmt || !fmt.byteRate || !fmt.blockAlign) return null;
      // streamed wavs may carry 0/0xFFFFFFFF: clamp to what's actually there
      const avail = totalBytes - body;
      const raw = size === 0 || size > avail ? avail : size;
      const dataBytes = raw - (raw % fmt.blockAlign);
      return { ...fmt, dataOffset: body, dataBytes, durationS: dataBytes / fmt.byteRate };
    }
    off = body + size + (size & 1);
  }
  return null;
}

/** New canonical 44-byte-header wav with the samples of [startS, endS). */
export function sliceWav(bytes: Uint8Array, info: WavInfo, startS: number, endS: number): Uint8Array {
  const frames = info.dataBytes / info.blockAlign;
  const f0 = Math.max(0, Math.min(frames, Math.floor(startS * info.sampleRate)));
  const f1 = Math.max(f0, Math.min(frames, Math.ceil(endS * info.sampleRate)));
  const len = (f1 - f0) * info.blockAlign;
  const out = new Uint8Array(44 + len);
  const dv = new DataView(out.buffer);
  const put = (o: number, s: string) => [...s].forEach((c, i) => (out[o + i] = c.charCodeAt(0)));
  put(0, "RIFF");
  dv.setUint32(4, 36 + len, true);
  put(8, "WAVE");
  put(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, info.channels, true);
  dv.setUint32(24, info.sampleRate, true);
  dv.setUint32(28, info.byteRate, true);
  dv.setUint16(32, info.blockAlign, true);
  dv.setUint16(34, info.bitsPerSample, true);
  put(36, "data");
  dv.setUint32(40, len, true);
  const from = info.dataOffset + f0 * info.blockAlign;
  out.set(bytes.subarray(from, from + len), 44);
  return out;
}

// ── planner ────────────────────────────────────────────────────

export interface ChunkWindow {
  index: number;
  startS: number;
  endS: number;
}

/**
 * Duration + size in, windows out. One window when it fits (or there's no
 * cap). Otherwise the fewest EQUAL windows, overlapping by `overlapS`, whose
 * size (at the file's average byte rate) fits `maxBytes`.
 */
export function planChunks(input: {
  durationS: number;
  sizeBytes: number;
  maxBytes: number | null;
  overlapS?: number;
}): ChunkWindow[] {
  const { durationS: D, sizeBytes, maxBytes } = input;
  const O = input.overlapS ?? DEFAULT_OVERLAP_S;
  if (!maxBytes || sizeBytes <= maxBytes || !(D > 0)) return [{ index: 0, startS: 0, endS: Math.max(0, D) }];
  // the cap in seconds of this audio, minus 1 KB for each slice's own header
  // and sample rounding — every slice must stay ≤ maxBytes
  const maxWinS = (Math.max(0, maxBytes - 1024) / sizeBytes) * D;
  if (maxWinS <= 2 * O) {
    throw new Error(
      `upload cap too small to chunk: ${maxWinS.toFixed(1)}s per request vs ${O}s overlap`,
    );
  }
  const n = Math.ceil((D - O) / (maxWinS - O));
  const L = (D + (n - 1) * O) / n;
  const windows: ChunkWindow[] = [];
  for (let i = 0; i < n; i++) {
    const startS = i * (L - O);
    windows.push({ index: i, startS, endS: i === n - 1 ? D : startS + L });
  }
  return windows;
}

// ── merge ──────────────────────────────────────────────────────

const r2 = (n: number) => Math.round(n * 100) / 100;
const mid = (x: { start: number; end: number }) => (x.start + x.end) / 2;
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Shifts every timestamp of a chunk transcript by its window start. */
export function offsetTranscript(t: Transcript, offsetS: number): Transcript {
  return {
    ...t,
    words: t.words.map((w) => ({ ...w, start: r2(w.start + offsetS), end: r2(w.end + offsetS) })),
    segments: t.segments.map((s) => ({ ...s, start: r2(s.start + offsetS), end: r2(s.end + offsetS) })),
  };
}

/**
 * Cut point for the seam between `prev` (already offset) and the next chunk,
 * whose shared audio is [ovStart, ovEnd]. Only the inner half of the overlap
 * is eligible (both chunks' edges are the unreliable part).
 */
export function chooseSeam(prev: Pick<Transcript, "words" | "segments">, ovStart: number, ovEnd: number): number {
  const center = (ovStart + ovEnd) / 2;
  const q = (ovEnd - ovStart) / 4;
  const lo = ovStart + q;
  const hi = ovEnd - q;
  // 1. a segment boundary of prev: clean for words AND segment texts
  const bounds = prev.segments.map((s) => s.end).filter((t) => t >= lo && t <= hi);
  if (bounds.length) {
    return bounds.reduce((a, b) => (Math.abs(b - center) < Math.abs(a - center) ? b : a));
  }
  // 2. the widest pause between prev's words
  let best: { at: number; width: number } | null = null;
  const ws = prev.words;
  for (let i = 0; i + 1 < ws.length; i++) {
    const gapStart = ws[i]!.end;
    const gapEnd = ws[i + 1]!.start;
    const at = (gapStart + gapEnd) / 2;
    if (at < lo || at > hi) continue;
    const width = gapEnd - gapStart;
    if (!best || width > best.width || (width === best.width && Math.abs(at - center) < Math.abs(best.at - center))) {
      best = { at, width };
    }
  }
  return best ? best.at : center;
}

/** Drops leading items of `next` that duplicate one of the last items of `kept`. */
function dropJunctionDuplicates<T extends { start: number; end: number }>(
  kept: T[],
  next: T[],
  text: (x: T) => string,
  toleranceS: number,
): T[] {
  const tail = kept.slice(-3);
  let i = 0;
  while (
    i < next.length &&
    tail.some((k) => norm(text(k)) !== "" && norm(text(k)) === norm(text(next[i]!)) && Math.abs(k.start - next[i]!.start) <= toleranceS)
  ) {
    i++;
  }
  return next.slice(i);
}

/** Joins texts, removing the longest word run that ends `a` and starts `b` (≥2 words). */
function joinOverlappingText(a: string, b: string): string {
  const aw = a.split(/\s+/).filter(Boolean);
  const bw = b.split(/\s+/).filter(Boolean);
  const max = Math.min(60, aw.length, bw.length);
  for (let k = max; k >= 2; k--) {
    let same = true;
    for (let j = 0; j < k && same; j++) same = norm(aw[aw.length - k + j]!) === norm(bw[j]!);
    if (same) return [...aw, ...bw.slice(k)].join(" ");
  }
  return [...aw, ...bw].join(" ").trim();
}

/** Stitches chunk transcripts (in window order) into one Transcript. */
export function mergeChunkTranscripts(
  parts: { window: ChunkWindow; transcript: Transcript }[],
  now: Date,
): Transcript {
  if (parts.length === 1) return parts[0]!.transcript;
  const shifted = parts.map((p) => offsetTranscript(p.transcript, p.window.startS));
  const seams: number[] = [];
  for (let k = 0; k + 1 < parts.length; k++) {
    seams.push(chooseSeam(shifted[k]!, parts[k + 1]!.window.startS, parts[k]!.window.endS));
  }
  let words: AsrWord[] = [];
  let segments: AsrSegment[] = [];
  shifted.forEach((t, k) => {
    const lo = k === 0 ? -Infinity : seams[k - 1]!;
    const hi = k === shifted.length - 1 ? Infinity : seams[k]!;
    const inside = (x: { start: number; end: number }) => mid(x) >= lo && mid(x) < hi;

    let ws = t.words;
    if (k > 0) {
      // resume where the previous chunk was cut: its first word after the seam
      const anchor = shifted[k - 1]!.words.find((w) => mid(w) >= lo);
      const j = anchor
        ? ws.findIndex((w) => norm(w.w) !== "" && norm(w.w) === norm(anchor.w) && Math.abs(w.start - anchor.start) <= 1)
        : -1;
      ws = j >= 0 ? ws.slice(j) : ws.filter((w) => mid(w) >= lo);
    }
    ws = ws.filter((w) => mid(w) < hi);
    words = words.concat(dropJunctionDuplicates(words, ws, (w) => w.w, 1));
    segments = segments.concat(dropJunctionDuplicates(segments, t.segments.filter(inside), (s) => s.text, 1.5));
  });

  const text = segments.length
    ? segments.map((s) => s.text).join(" ").replace(/\s+/g, " ").trim()
    : shifted.map((t) => t.text.trim()).reduce((acc, t) => (acc ? joinOverlappingText(acc, t) : t), "");

  // language: most frequent non-null (ties → earliest chunk)
  const counts = new Map<string, number>();
  for (const t of shifted) if (t.language) counts.set(t.language, (counts.get(t.language) ?? 0) + 1);
  let language: string | null = null;
  for (const [l, c] of counts) if (language === null || c > counts.get(language)!) language = l;

  const first = shifted[0]!;
  return {
    text,
    language,
    words,
    segments,
    model: shifted.find((t) => t.model)?.model,
    transcribedAt: now.toISOString(),
    wordConfidence: first.wordConfidence,
  };
}

// ── orchestration ──────────────────────────────────────────────

/**
 * Transcribes audio of any length: one request when it fits the api's upload
 * cap (exactly the pre-chunking path), otherwise planned windows transcribed
 * in order and merged.
 */
export async function transcribeAudio(
  cfg: AsrProviderConfig,
  audio: AsrAudio,
  deps: AsrDeps,
  opts: { overlapS?: number; parallel?: number } = {},
): Promise<Transcript> {
  const cap = cfg.maxUploadBytes;
  const info = cfg.error ? null : parseWav(audio.bytes); // header walk only: cheap
  if (!cfg.error) observeSafe(deps, { type: "audio", bytes: audio.bytes.length, seconds: info ? info.durationS : null });
  if (cfg.error || !cap || audio.bytes.length <= cap) {
    if (!cfg.error) observeSafe(deps, { type: "chunks", count: 1 });
    return transcribeWith(cfg, audio, deps);
  }
  const mb = (n: number) => (n / 1_000_000).toFixed(1);
  if (!info) {
    observeSafe(deps, { type: "split_failed" });
    throw new Error(
      `audio is ${mb(audio.bytes.length)} MB, over the ${mb(cap)} MB upload cap of the ${cfg.api} api, ` +
        "and isn't PCM wav — can't split it",
    );
  }
  let windows: ChunkWindow[];
  try {
    windows = planChunks({ durationS: info.durationS, sizeBytes: audio.bytes.length, maxBytes: cap, overlapS: opts.overlapS });
  } catch (e) {
    observeSafe(deps, { type: "split_failed" });
    throw e;
  }
  observeSafe(deps, { type: "chunks", count: windows.length });
  const overlapS = opts.overlapS ?? DEFAULT_OVERLAP_S;
  deps.log?.(
    `ASR: ${mb(audio.bytes.length)} MB (${Math.round(info.durationS)}s) over the ${mb(cap)} MB cap → ` +
      `${windows.length} chunks of ~${Math.round(windows[0]!.endS - windows[0]!.startS)}s, ${overlapS}s overlap`,
  );
  const base = audio.filename.replace(/\.wav$/i, "");
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  const nowMs = () => (deps.now?.() ?? new Date()).getTime();

  // up to ASR_MAX_PARALLEL_CHUNKS at once; results come back BY INDEX, so the
  // merge below still sees the chunks in window order (asr-scheduler.ts)
  const transcripts = await runChunksInParallel(
    windows.length,
    async (i, ctl) => {
      const w = windows[i]!;
      const piece: AsrAudio = {
        bytes: sliceWav(audio.bytes, info, w.startS, w.endS), // sliced lazily: only in-flight chunks hold a copy
        filename: `${base}-part${w.index + 1}of${windows.length}.wav`,
      };
      try {
        return await transcribeWith(cfg, piece, {
          ...deps,
          sleep,
          signal: ctl.signal,
          acquire: ctl.acquire,
          observe: (o) => {
            observeSafe(deps, o);
            if (o.type === "retry" && o.reason === "rate_limited") {
              ctl.onRateLimited(o.delayMs);
              deps.log?.(
                `ASR: rate limited on chunk ${w.index + 1} — holding all requests for ` +
                  `${(o.delayMs / 1000).toFixed(1)}s, then 1 at a time for the rest of this transcription`,
              );
            }
          },
        });
      } catch (e) {
        throw new Error(
          `chunk ${w.index + 1}/${windows.length} (${w.startS.toFixed(1)}–${w.endS.toFixed(1)}s) failed: ` +
            (e instanceof Error ? e.message : String(e)),
        );
      }
    },
    { nowMs, sleep },
    { cap: opts.parallel, onSettled: (st) => observeSafe(deps, { type: "schedule", ...st }) },
  );
  return mergeChunkTranscripts(
    windows.map((window, i) => ({ window, transcript: transcripts[i]! })),
    deps.now?.() ?? new Date(),
  );
}
