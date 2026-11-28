/**
 * Parallel chunks (src/shared/asr-scheduler.ts + transcribeAudio) — driven by
 * FAKE TIMERS: servers "take time" in virtual ms, Retry-After waits are
 * virtual, nothing really sleeps, no network. Checks: the cap, results in
 * window order whatever finishes first, the 429 hold-back (gate + request
 * limit 1), abort-on-failure, and the stitched transcript.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../src/shared/asr-adapters";
import { parseWav, transcribeAudio } from "../src/shared/asr-chunking";
import { resolveAsrProvider } from "../src/shared/asr-provider";
import { ASR_MAX_PARALLEL_CHUNKS, runChunksInParallel, type ChunkControl } from "../src/shared/asr-scheduler";
import { asrSpanEndAttributes, createAsrRecorder } from "../src/shared/asr-telemetry";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

const deps = { nowMs: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };
const after = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs a promise to completion on virtual time. */
async function settle<T>(p: Promise<T>): Promise<{ value?: T; error?: unknown; at: number }> {
  let out: { value?: T; error?: unknown } | null = null;
  p.then((value) => (out = { value }), (error) => (out = { error }));
  for (let i = 0; i < 10_000 && !out; i++) await vi.advanceTimersByTimeAsync(100);
  if (!out) throw new Error("never settled");
  return { ...(out as object), at: Date.now() };
}

/** A fake chunk job: one "request" of `ms` virtual ms, slot held while it runs. */
function job(ms: (i: number) => number, log: { i: number; start: number; end: number }[]) {
  return async (i: number, ctl: ChunkControl) => {
    const release = await ctl.acquire();
    const start = Date.now();
    await after(ms(i));
    release();
    log.push({ i, start, end: Date.now() });
    return `r${i}`;
  };
}

describe("runChunksInParallel", () => {
  it("default cap is 3", () => {
    expect(ASR_MAX_PARALLEL_CHUNKS).toBe(3);
  });

  it("runs ≤ cap at once, and results come back BY INDEX even when later chunks finish first", async () => {
    const log: { i: number; start: number; end: number }[] = [];
    const stats: unknown[] = [];
    // chunk i takes (6 - i) s: later chunks are faster
    const r = await settle(runChunksInParallel(6, job((i) => (6 - i) * 1000, log), deps, { onSettled: (s) => stats.push(s) }));
    expect(r.value).toEqual(["r0", "r1", "r2", "r3", "r4", "r5"]);
    expect(log.map((x) => x.i)).not.toEqual([0, 1, 2, 3, 4, 5]); // completion order really differed
    // running at the same instant, checked at every start time
    const maxConcurrent = Math.max(...log.map((a) => log.filter((b) => b.start <= a.start && a.start < b.end).length));
    expect(maxConcurrent).toBe(3);
    expect(stats).toEqual([{ cap: 3, peakInFlight: 3, holds: 0 }]);
  });

  it("parallel is faster: 6 × 10 s chunks with cap 3 finish at 20 s, not 60 s", async () => {
    const r = await settle(runChunksInParallel(6, job(() => 10_000, []), deps));
    expect(r.at).toBeLessThanOrEqual(20_100);
    const seq = await settle(runChunksInParallel(6, job(() => 10_000, []), deps, { cap: 1 }));
    expect(seq.at - r.at).toBeGreaterThanOrEqual(60_000 - 100);
  });

  it("fewer chunks than the cap → all at once", async () => {
    const stats: { peakInFlight: number }[] = [];
    await settle(runChunksInParallel(2, job(() => 1000, []), deps, { onSettled: (s) => stats.push(s) }));
    expect(stats[0]!.peakInFlight).toBe(2);
  });

  it("429 → gate closes for the asked delay (no request starts), then 1 request at a time for the rest", async () => {
    const log: { i: number; start: number; end: number }[] = [];
    const stats: { holds: number }[] = [];
    const run = async (i: number, ctl: ChunkControl) => {
      const release = await ctl.acquire();
      const start = Date.now();
      await after(1000);
      release();
      if (i === 0 && !log.some((x) => x.i === 0)) {
        log.push({ i: -1, start, end: Date.now() }); // the rate-limited try
        ctl.onRateLimited(20_000); // "Retry-After: 20" at t=1 s
        const again = await ctl.acquire(); // chunk 0's retry also waits for the gate
        const s2 = Date.now();
        await after(1000);
        again();
        log.push({ i, start: s2, end: Date.now() });
        return `r${i}`;
      }
      log.push({ i, start, end: Date.now() });
      return `r${i}`;
    };
    const r = await settle(runChunksInParallel(6, run, deps, { onSettled: (s) => stats.push(s) }));
    expect(r.value).toEqual(["r0", "r1", "r2", "r3", "r4", "r5"]);
    const afterHold = log.filter((x) => x.i >= 0 && x.start >= 1000);
    // nothing started while the gate was closed (1 s → 21 s)…
    expect(log.filter((x) => x.start > 1000 && x.start < 21_000)).toEqual([]);
    // …then strictly one at a time
    for (let k = 1; k < afterHold.length; k++) expect(afterHold[k]!.start).toBeGreaterThanOrEqual(afterHold[k - 1]!.end);
    expect(stats[0]!.holds).toBe(1);
  });

  it("first failure aborts the in-flight siblings, starts nothing new, throws that first error", async () => {
    const started: number[] = [];
    const abortedSeen: number[] = [];
    const run = async (i: number, ctl: ChunkControl) => {
      started.push(i);
      const release = await ctl.acquire();
      try {
        if (i === 1) {
          await after(500);
          throw new Error("chunk 1 broke");
        }
        await new Promise<void>((res, rej) => {
          const t = setTimeout(res, 10_000);
          ctl.signal.addEventListener("abort", () => {
            clearTimeout(t);
            abortedSeen.push(i);
            rej(new Error(`aborted ${i}`));
          });
        });
        return i;
      } finally {
        release();
      }
    };
    const r = await settle(runChunksInParallel(6, run, deps));
    expect((r.error as Error).message).toBe("chunk 1 broke");
    expect(started).toEqual([0, 1, 2]);
    expect(abortedSeen.sort()).toEqual([0, 2]);
    expect(r.at).toBeLessThan(1000); // didn't wait the siblings' 10 s
  });

  it("a chunk waiting for a slot gives up as soon as a sibling fails, even if the slot holder ignores the abort", async () => {
    let waiterReturnedAt = -1;
    const run = async (i: number, ctl: ChunkControl) => {
      if (i === 0) {
        ctl.onRateLimited(0); // limit → 1
        const rel = await ctl.acquire();
        await after(10_000); // holds its slot and does NOT react to the abort
        rel();
        return 0;
      }
      if (i === 1) {
        await after(10); // let chunk 0 take the only slot
        const rel = await ctl.acquire(); // blocked behind chunk 0…
        waiterReturnedAt = Date.now(); // …until the abort wakes it
        rel();
        throw new Error("aborted");
      }
      await after(1_000);
      throw new Error("chunk 2 failed without ever sending"); // e.g. slicing blew up
    };
    const r = await settle(runChunksInParallel(3, run, deps));
    expect((r.error as Error).message).toBe("chunk 2 failed without ever sending");
    expect(waiterReturnedAt).toBeGreaterThanOrEqual(1_000);
    expect(waiterReturnedAt).toBeLessThan(10_000); // not left hanging until the holder finished
  });

  it("acquirers blocked on the request limit see the abort instead of hanging", async () => {
    const run = async (i: number, ctl: ChunkControl) => {
      if (i === 0) {
        ctl.onRateLimited(0); // limit → 1
        const rel = await ctl.acquire();
        await after(100);
        rel();
        throw new Error("boom");
      }
      const rel = await ctl.acquire(); // blocked behind chunk 0, then aborted
      rel();
      if (ctl.signal.aborted) throw new Error("aborted");
      await after(100);
      return i;
    };
    const r = await settle(runChunksInParallel(3, run, deps));
    expect((r.error as Error).message).toBe("boom");
  });
});

// ── end to end: transcribeAudio against simulated servers ─────────────

function makeWav(seconds: number, sampleRate = 8000): Uint8Array {
  const frames = seconds * sampleRate;
  const b = Buffer.alloc(44 + frames * 2);
  b.write("RIFF", 0); b.writeUInt32LE(b.length - 8, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(frames * 2, 40);
  for (let f = 0; f < frames; f++) b.writeInt16LE(Math.floor((f / sampleRate) * 100), 44 + f * 2); // centiseconds
  return new Uint8Array(b);
}

/** Script: one word per second ("w0", "w1", …), 0.4 s long, one segment per 5 s. */
function script(seconds: number) {
  const words = Array.from({ length: seconds }, (_, s) => ({ w: `w${s}`, start: s + 0.3, end: s + 0.7 }));
  const segments = Array.from({ length: Math.ceil(seconds / 5) }, (_, k) => {
    const ws = words.slice(k * 5, k * 5 + 5);
    return { start: ws[0]!.start, end: ws.at(-1)!.end, text: ws.map((w) => w.w).join(" ") };
  });
  return { words, segments };
}

/**
 * Simulated OpenAI: reads which audio it got, answers verbose_json for the script
 * words inside it after `processMs(chunk)` virtual ms; `gate` may answer 429 instead.
 */
function server(truth: ReturnType<typeof script>, o: { processMs: (startS: number) => number; gate?: (inFlight: number, t: number) => Response | null }) {
  let inFlight = 0;
  const requests: { startS: number; at: number; status: number; inFlight: number }[] = [];
  const fetch: FetchLike = vi.fn(async (_u: string, init?: RequestInit) => {
    const file = (init!.body as FormData).get("file") as File;
    const wav = new Uint8Array(await file.arrayBuffer());
    const info = parseWav(wav)!;
    const s0 = new DataView(wav.buffer).getInt16(info.dataOffset, true) / 100;
    const limited = o.gate?.(inFlight, Date.now());
    if (limited) {
      requests.push({ startS: s0, at: Date.now(), status: limited.status, inFlight });
      return limited;
    }
    inFlight++;
    requests.push({ startS: s0, at: Date.now(), status: 200, inFlight });
    try {
      await new Promise<void>((res, rej) => {
        const t = setTimeout(res, o.processMs(s0));
        init!.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          rej(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    } finally {
      inFlight--;
    }
    const s1 = s0 + info.durationS;
    const rel = (x: number) => +(x - s0).toFixed(2);
    const words = truth.words.filter((w) => w.start >= s0 && w.end <= s1).map((w) => ({ word: w.w, start: rel(w.start), end: rel(w.end) }));
    const segments = truth.segments
      .map((s) => words.filter((w) => w.start + s0 >= s.start - 0.01 && w.end + s0 <= s.end + 0.01))
      .filter((ws) => ws.length)
      .map((ws) => ({ start: ws[0]!.start, end: ws.at(-1)!.end, text: ws.map((w) => w.word).join(" "), avg_logprob: -0.1 }));
    return Response.json({ language: "portuguese", text: segments.map((s) => s.text).join(" "), segments, words });
  });
  return { fetch, requests };
}

const openai = (cap: number) => ({
  ...resolveAsrProvider({}, { VOICECAST_ASR_URLS: "oa|https://oa.example/v1", VOICECAST_ASR_API: "openai", VOICECAST_ASR_KEY: "k" }),
  maxUploadBytes: cap,
});
// 60 s of 8 kHz audio (960 KB) with a 150 KB cap and 2 s overlap → 8 chunks of ~9 s
const AUDIO = () => ({ bytes: makeWav(60), filename: "s.wav" });
const OPTS = { overlapS: 2 };
const clock = () => ({ now: () => new Date(Date.now()), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) });

describe("transcribeAudio — parallel chunks end to end (fake timers)", () => {
  it("3 in flight, later chunks finishing first: stitched result == the one-at-a-time result, words == the script", async () => {
    const truth = script(60);
    const fixedNow = { now: () => new Date(0) }; // same transcribedAt for both runs
    // earlier chunks are SLOWER, so completion order is reversed within each wave
    const s = server(truth, { processMs: (startS) => 30_000 - startS * 300 });
    const rec = createAsrRecorder(openai(150_000));
    const r = await settle(transcribeAudio(openai(150_000), AUDIO(), { fetch: s.fetch, ...clock(), ...fixedNow, observe: rec.observe }, OPTS));
    const t = r.value!;
    expect(s.requests).toHaveLength(8);
    expect(Math.max(...s.requests.map((q) => q.inFlight))).toBe(3);
    const finishOrder = [...s.requests].sort((a, b) => a.at + 30_000 - a.startS * 300 - (b.at + 30_000 - b.startS * 300));
    expect(finishOrder.map((q) => q.startS)).not.toEqual(s.requests.map((q) => q.startS)); // really out of order
    expect(t.words.map((w) => [w.w, w.start, w.end])).toEqual(truth.words.map((w) => [w.w, w.start, w.end]));
    // the decisive check: parallel stitching == sequential stitching, field for field
    const seq = await settle(
      transcribeAudio(openai(150_000), AUDIO(), { fetch: server(truth, { processMs: (x) => 30_000 - x * 300 }).fetch, ...clock(), ...fixedNow }, { ...OPTS, parallel: 1 }),
    );
    expect(t).toEqual(seq.value);
    const sum = rec.finish({ ok: true }, r.at);
    expect(asrSpanEndAttributes(sum)).toMatchObject({ "asr.chunks": 8, "asr.parallel.cap": 3, "asr.parallel.peak": 3, "asr.parallel.holds": 0 });
  });

  it("wall time: ~3× faster than one at a time", async () => {
    const truth = script(60);
    const par = await settle(transcribeAudio(openai(150_000), AUDIO(), { fetch: server(truth, { processMs: () => 10_000 }).fetch, ...clock() }, OPTS));
    vi.setSystemTime(0);
    const seq = await settle(transcribeAudio(openai(150_000), AUDIO(), { fetch: server(truth, { processMs: () => 10_000 }).fetch, ...clock() }, { ...OPTS, parallel: 1 }));
    expect(par.at).toBeLessThanOrEqual(30_200); // 8 chunks / 3 → 3 waves × 10 s
    expect(seq.at).toBeGreaterThanOrEqual(80_000);
  });

  it("429 with Retry-After: nothing is sent during the hold, then strictly one request at a time — and it all succeeds", async () => {
    const truth = script(60);
    let tripped = false;
    const s = server(truth, {
      processMs: () => 5_000,
      // the 2nd request ever gets "429, Retry-After: 30"
      gate: () => {
        if (tripped || s.requests.length !== 1) return null;
        tripped = true;
        return new Response("{}", { status: 429, headers: { "retry-after": "30" } });
      },
    });
    const rec = createAsrRecorder(openai(150_000));
    const r = await settle(transcribeAudio(openai(150_000), AUDIO(), { fetch: s.fetch, ...clock(), observe: rec.observe }, OPTS));
    expect(r.value!.words.map((w) => w.w)).toEqual(truth.words.map((w) => w.w));
    const limitedAt = s.requests.find((q) => q.status === 429)!.at;
    // during the hold: no new request at all (the one already in flight just finishes)
    expect(s.requests.filter((q) => q.at > limitedAt && q.at < limitedAt + 30_000)).toEqual([]);
    // after it: never more than one in flight
    expect(Math.max(...s.requests.filter((q) => q.at >= limitedAt + 30_000).map((q) => q.inFlight))).toBe(1);
    expect(asrSpanEndAttributes(rec.finish({ ok: true }, r.at))).toMatchObject({ "asr.parallel.holds": 1, "asr.retries": 1, "asr.outcome": "ok" });
  });

  it("a server that only allows ONE request at a time: holding back finishes; keeping 3 going would exhaust attempts", async () => {
    const truth = script(60);
    const busy = () => new Response("{}", { status: 429, headers: { "retry-after": "2" } });
    const s = server(truth, { processMs: () => 5_000, gate: (inFlight) => (inFlight >= 1 ? busy() : null) });
    const r = await settle(transcribeAudio(openai(150_000), AUDIO(), { fetch: s.fetch, ...clock() }, OPTS));
    expect(r.error).toBeUndefined();
    expect(r.value!.words.map((w) => w.w)).toEqual(truth.words.map((w) => w.w));
    // no chunk burned all 3 attempts: at most 2 collisions happened before dropping to 1
    expect(s.requests.filter((q) => q.status === 429).length).toBeLessThanOrEqual(2);
  });

  it("a failing chunk aborts the in-flight siblings (their requests are cancelled, not finished) and nothing new starts", async () => {
    const truth = script(60);
    const s = server(truth, {
      processMs: () => 20_000,
      gate: (_n, t) => (t >= 0 && s.requests.length === 1 ? new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 }) : null),
    });
    const rec = createAsrRecorder(openai(150_000));
    const r = await settle(transcribeAudio(openai(150_000), AUDIO(), { fetch: s.fetch, ...clock(), observe: rec.observe }, OPTS));
    expect((r.error as Error).message).toMatch(/^chunk 2\/8 .* failed: ASR unavailable \(HTTP 401 from oa — key rejected/);
    expect(s.requests).toHaveLength(3); // chunks 1–3 only; 4–8 never sent
    expect(r.at).toBeLessThan(20_000); // siblings were cancelled, not awaited for 20 s
    const sum = rec.finish({ ok: false }, r.at);
    expect(sum).toMatchObject({ outcome: "failed", errorKind: "auth" }); // the real cause, not the sibling aborts
    expect(sum.attempts).toBe(1); // aborted sibling attempts aren't counted as failures
  });
});
