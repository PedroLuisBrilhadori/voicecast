/**
 * Transient-failure retries (src/shared/asr-retry.ts) — PURE policy, then the
 * loop in transcribeWith driven by a MOCKED fetch and an instant fake sleep:
 * no real waiting, no network, no electron.
 */
import { describe, expect, it, vi } from "vitest";
import { transcribeWith, type FetchLike } from "../src/shared/asr-adapters";
import { backoffDelayMs } from "../src/shared/asr-host-logic";
import { resolveAsrProvider } from "../src/shared/asr-provider";
import {
  ASR_MAX_ATTEMPTS,
  decideRetry,
  isRetryableNetworkError,
  isRetryableStatus,
  parseRetryAfter,
} from "../src/shared/asr-retry";

const NOW = new Date("2026-11-28T12:00:00.000Z");
const AUDIO = { bytes: new Uint8Array([1, 2, 3]), filename: "a.wav" };
const OK = { text: "ok", language: "portuguese", segments: [], words: [] };
const headers = (h: Record<string, string>) => new Headers(h);
const netError = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

describe("isRetryableStatus", () => {
  it("429, 408 and transient 5xx (incl. gateway 52x) → retry", () => {
    for (const s of [408, 429, 500, 502, 503, 504, 507, 520, 524, 529]) expect(isRetryableStatus(s), String(s)).toBe(true);
  });
  it("client errors and permanent 5xx → no retry", () => {
    for (const s of [400, 401, 403, 404, 409, 413, 415, 422, 501, 505, 506, 508, 510, 511]) {
      expect(isRetryableStatus(s), String(s)).toBe(false);
    }
  });
  it("OpenAI 429 insufficient_quota is billing, not rate → no retry; rate_limit_exceeded → retry", () => {
    expect(isRetryableStatus(429, JSON.stringify({ error: { code: "insufficient_quota", type: "insufficient_quota" } }))).toBe(false);
    expect(isRetryableStatus(429, JSON.stringify({ error: { code: "rate_limit_exceeded" } }))).toBe(true);
    expect(isRetryableStatus(429, "Too Many Requests")).toBe(true);
  });
});

describe("isRetryableNetworkError", () => {
  it("connection reset / broken socket → retry", () => {
    for (const c of ["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]) expect(isRetryableNetworkError(netError(c)), c).toBe(true);
  });
  it("refused / DNS / our own timeout / unknown → fail over instead", () => {
    for (const c of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]) {
      expect(isRetryableNetworkError(netError(c)), c).toBe(false);
    }
    expect(isRetryableNetworkError(new DOMException("timed out", "TimeoutError"))).toBe(false);
    expect(isRetryableNetworkError(new Error("unexpected OpenAI response"))).toBe(false);
    expect(isRetryableNetworkError(null)).toBe(false);
  });
});

describe("parseRetryAfter", () => {
  const now = NOW.getTime();
  it("seconds (int or decimal)", () => {
    expect(parseRetryAfter(headers({ "retry-after": "7" }), now)).toBe(7_000);
    expect(parseRetryAfter(headers({ "retry-after": "1.5" }), now)).toBe(1_500);
  });
  it("retry-after-ms (OpenAI) wins over retry-after", () => {
    expect(parseRetryAfter(headers({ "retry-after-ms": "250", "retry-after": "9" }), now)).toBe(250);
  });
  it("HTTP-date relative to the injected clock; past dates → 0", () => {
    expect(parseRetryAfter(headers({ "retry-after": new Date(now + 30_000).toUTCString() }), now)).toBe(30_000);
    expect(parseRetryAfter(headers({ "retry-after": new Date(now - 5_000).toUTCString() }), now)).toBe(0);
  });
  it("absent or garbage → null (use backoff)", () => {
    expect(parseRetryAfter(headers({}), now)).toBeNull();
    expect(parseRetryAfter(headers({ "retry-after": "soon" }), now)).toBeNull();
    expect(parseRetryAfter(undefined, now)).toBeNull();
  });
});

describe("decideRetry", () => {
  const base = { provider: "external" as const, nowMs: NOW.getTime() };

  it("reuses the host supervisor's backoff: 5s, then 10s, then gives up after ASR_MAX_ATTEMPTS", () => {
    expect(ASR_MAX_ATTEMPTS).toBe(3);
    expect(decideRetry({ ...base, attempt: 1, status: 503 })).toMatchObject({ retry: true, delayMs: backoffDelayMs(1) });
    expect(decideRetry({ ...base, attempt: 2, status: 503 })).toMatchObject({ retry: true, delayMs: backoffDelayMs(2) });
    expect(backoffDelayMs(1)).toBe(5_000);
    expect(decideRetry({ ...base, attempt: 3, status: 503 })).toMatchObject({ retry: false });
  });

  it("Retry-After is honored instead of backoff, even when shorter", () => {
    expect(decideRetry({ ...base, attempt: 1, status: 429, headers: headers({ "retry-after": "2" }) })).toMatchObject({
      retry: true,
      delayMs: 2_000,
    });
  });

  it("Retry-After beyond the 60 s cap → don't wait, fail over (with a detail for the error)", () => {
    const d = decideRetry({ ...base, attempt: 1, status: 429, headers: headers({ "retry-after": "120" }) });
    expect(d).toMatchObject({ retry: false, detail: "server asked to retry after 120s, over the 60s cap" });
  });

  it("non-transient answers and the local provider never retry", () => {
    expect(decideRetry({ ...base, attempt: 1, status: 400 }).retry).toBe(false);
    expect(decideRetry({ ...base, provider: "local", attempt: 1, status: 503 }).retry).toBe(false);
  });

  it("network reset → backoff retry", () => {
    expect(decideRetry({ ...base, attempt: 1, error: netError("ECONNRESET") })).toMatchObject({ retry: true, delayMs: 5_000 });
  });
});

// ── the loop, with a mocked fetch and an instant sleep ─────────────────

/** Scripted endpoint: answers from `steps` in order, per URL prefix. */
function scripted(steps: Record<string, (() => Response | Promise<Response>)[]>) {
  const calls: { url: string; body: FormData }[] = [];
  const fetch: FetchLike = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init!.body as FormData });
    const key = Object.keys(steps).find((k) => url.startsWith(k))!;
    const step = steps[key]!.shift();
    if (!step) throw new Error(`unexpected extra call to ${url}`);
    return step();
  });
  return { fetch, calls };
}
const json = (status: number, body: unknown, h: Record<string, string> = {}) => () =>
  new Response(JSON.stringify(body), { status, headers: h });

const external = (urls = "a|https://a.example") =>
  resolveAsrProvider({}, { VOICECAST_ASR_URLS: urls, VOICECAST_ASR_API: "openai", VOICECAST_ASR_KEY: "k" });

function fakeClock() {
  const waits: number[] = [];
  const logs: string[] = [];
  return { waits, logs, deps: { now: () => NOW, sleep: async (ms: number) => void waits.push(ms), log: (m: string) => void logs.push(m) } };
}

describe("transcribeWith — retries the same endpoint before failing over", () => {
  it("429 with Retry-After: 3 → waits exactly 3 s, same endpoint, then succeeds", async () => {
    const { fetch, calls } = scripted({ "https://a.": [json(429, { error: { message: "slow down" } }, { "retry-after": "3" }), json(200, OK)] });
    const c = fakeClock();
    const t = await transcribeWith(external(), AUDIO, { fetch, ...c.deps });
    expect(t.text).toBe("ok");
    expect(calls.map((x) => x.url)).toEqual(Array(2).fill("https://a.example/v1/audio/transcriptions"));
    expect(c.waits).toEqual([3_000]);
    expect(c.logs.join("\n")).toMatch(/HTTP 429, Retry-After 3\.0s from a — retrying in 3\.0s \(attempt 2\/3\)/);
  });

  it("503, 503, 200 → backoff 5 s then 10 s, success on the 3rd attempt", async () => {
    const { fetch, calls } = scripted({ "https://a.": [json(503, {}), json(503, {}), json(200, OK)] });
    const c = fakeClock();
    await transcribeWith(external(), AUDIO, { fetch, ...c.deps });
    expect(calls).toHaveLength(3);
    expect(c.waits).toEqual([5_000, 10_000]);
  });

  it("each attempt sends a fresh, complete multipart body", async () => {
    const { fetch, calls } = scripted({ "https://a.": [json(502, {}), json(200, OK)] });
    await transcribeWith(external(), AUDIO, { fetch, ...fakeClock().deps });
    expect(calls[0]!.body).not.toBe(calls[1]!.body);
    for (const c of calls) {
      expect((c.body.get("file") as File).name).toBe("a.wav");
      expect(c.body.get("model")).toBe("whisper-1");
    }
  });

  it("connection reset then success → retried", async () => {
    const { fetch, calls } = scripted({ "https://a.": [() => Promise.reject(netError("ECONNRESET")), json(200, OK)] });
    const c = fakeClock();
    await transcribeWith(external(), AUDIO, { fetch, ...c.deps });
    expect(calls).toHaveLength(2);
    expect(c.waits).toEqual([5_000]);
  });

  it("exhausted on one endpoint → fails over to the next, which gets its own attempts", async () => {
    const { fetch, calls } = scripted({
      "https://a.": [json(503, {}), json(503, {}), json(503, {})],
      "https://b.": [json(500, {}), json(200, OK)],
    });
    const c = fakeClock();
    await transcribeWith(external("a|https://a.example,b|https://b.example"), AUDIO, { fetch, ...c.deps });
    expect(calls.map((x) => x.url[8])).toEqual(["a", "a", "a", "b", "b"]);
    expect(c.waits).toEqual([5_000, 10_000, 5_000]); // backoff restarts per endpoint
  });

  it("all attempts fail → error names the last failure and the attempt count", async () => {
    const { fetch } = scripted({ "https://a.": [json(503, {}), json(503, {}), json(503, { error: { message: "still down" } })] });
    await expect(transcribeWith(external(), AUDIO, { fetch, ...fakeClock().deps })).rejects.toThrow(
      "ASR unavailable (HTTP 503 from a: still down (after 3 attempts))",
    );
  });

  it("Retry-After over the cap → no wait at all, straight to the next endpoint", async () => {
    const { fetch, calls } = scripted({
      "https://a.": [json(429, {}, { "retry-after": "600" })],
      "https://b.": [json(200, OK)],
    });
    const c = fakeClock();
    await transcribeWith(external("a|https://a.example,b|https://b.example"), AUDIO, { fetch, ...c.deps });
    expect(calls.map((x) => x.url[8])).toEqual(["a", "b"]);
    expect(c.waits).toEqual([]);
  });

  it("…and with no other endpoint the error says why it didn't wait", async () => {
    const { fetch } = scripted({ "https://a.": [json(429, {}, { "retry-after": "600" })] });
    await expect(transcribeWith(external(), AUDIO, { fetch, ...fakeClock().deps })).rejects.toThrow(
      /HTTP 429 from a \(server asked to retry after 600s, over the 60s cap\)/,
    );
  });

  it("429 insufficient_quota, 400, 401 → one call, no wait", async () => {
    for (const [status, body] of [
      [429, { error: { code: "insufficient_quota", message: "You exceeded your current quota" } }],
      [400, { error: { message: "bad file" } }],
      [401, { error: { message: "bad key" } }],
    ] as const) {
      const { fetch, calls } = scripted({ "https://a.": [json(status, body)] });
      const c = fakeClock();
      await expect(transcribeWith(external(), AUDIO, { fetch, ...c.deps })).rejects.toThrow(`HTTP ${status}`);
      expect(calls).toHaveLength(1);
      expect(c.waits).toEqual([]);
    }
  });

  it("refused connection → no retry (endpoint isn't there), fail over immediately", async () => {
    const { fetch, calls } = scripted({
      "https://a.": [() => Promise.reject(netError("ECONNREFUSED"))],
      "https://b.": [json(200, OK)],
    });
    const c = fakeClock();
    await transcribeWith(external("a|https://a.example,b|https://b.example"), AUDIO, { fetch, ...c.deps });
    expect(calls.map((x) => x.url[8])).toEqual(["a", "b"]);
    expect(c.waits).toEqual([]);
  });

  it("local provider: a 503 is NOT retried (as before)", async () => {
    const { fetch, calls } = scripted({ "http://127.0.0.1:8701": [json(503, { detail: "model loading" })] });
    const c = fakeClock();
    await expect(transcribeWith(resolveAsrProvider({}, {}), AUDIO, { fetch, ...c.deps })).rejects.toThrow(/HTTP 503/);
    expect(calls).toHaveLength(1);
    expect(c.waits).toEqual([]);
  });
});
