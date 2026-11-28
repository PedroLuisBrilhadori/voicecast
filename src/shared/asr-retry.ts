/**
 * Retry policy for ASR transcription requests — PURE (no timers, no I/O).
 * transcribeWith (asr-adapters.ts) asks `decideRetry` after every failed
 * attempt: retry the SAME endpoint after `delayMs`, or give up on it and fail
 * over to the next one (then fail, as before).
 *
 * - Only the EXTERNAL provider retries. Our local service's 5xx are either
 *   permanent (model missing from the offline cache, CUDA libs) or already
 *   waited server-side (503 "model loading" after MODEL_WAIT_S=180s), and its
 *   crashes are the host supervisor's job.
 * - Retryable: 408, 429 and 5xx — except the 5xx that mean "this will never
 *   work" (501, 505, 506, 508, 510, 511) and OpenAI's 429 `insufficient_quota`
 *   (billing, not rate). Network: connection reset / broken socket. NOT our own
 *   request timeout (that attempt already took up to 10 min), refused
 *   connections or DNS failures (the endpoint isn't there → fail over now).
 * - Up to ASR_MAX_ATTEMPTS per endpoint. Delay: the server's Retry-After
 *   (`retry-after-ms`, `retry-after` seconds or HTTP-date) when sent, else the
 *   host supervisor's backoff (backoffDelayMs: 5s → 10s …, capped at 60s). A
 *   Retry-After beyond ASR_MAX_RETRY_WAIT_MS isn't waited: fail over instead
 *   (retrying sooner than asked is pointless).
 */
import { backoffDelayMs } from "./asr-host-logic";
import type { AsrProviderId } from "./asr-provider";

/** Attempts per endpoint, including the first one. */
export const ASR_MAX_ATTEMPTS = 3;
/** Longest wait we accept between attempts (same cap as backoffDelayMs). */
export const ASR_MAX_RETRY_WAIT_MS = 60_000;

const PERMANENT_5XX = new Set([501, 505, 506, 508, 510, 511]);
const RETRYABLE_NET_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"]);

export type RetryDecision =
  /** kind: closed telemetry reason (rate_limited | server_error | timeout | network). */
  | { retry: true; delayMs: number; reason: string; kind: "rate_limited" | "server_error" | "timeout" | "network" }
  /** `detail`: worth appending to the final error (why we didn't retry). */
  | { retry: false; reason: string; detail?: string };

/** Is this HTTP answer worth another try on the same endpoint? */
export function isRetryableStatus(status: number, body = ""): boolean {
  if (status === 429) {
    try {
      const e = (JSON.parse(body) as { error?: { code?: unknown; type?: unknown } }).error;
      if (e?.code === "insufficient_quota" || e?.type === "insufficient_quota") return false;
    } catch {}
    return true;
  }
  if (status === 408) return true;
  return status >= 500 && status <= 599 && !PERMANENT_5XX.has(status);
}

/** Transient network failure? (undici puts the errno-style code on `cause`.) */
export function isRetryableNetworkError(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const err = e as { name?: unknown; code?: unknown; cause?: unknown };
  if (err.name === "TimeoutError" || err.name === "AbortError") return false; // our own deadline
  const codes = [err.code, (err.cause as { code?: unknown } | undefined)?.code];
  return codes.some((c) => typeof c === "string" && RETRYABLE_NET_CODES.has(c));
}

/** Minimal header reader (Response.headers satisfies it). */
export interface HeaderLike {
  get(name: string): string | null;
}

/** Server-requested delay in ms, or null when absent/unparseable. */
export function parseRetryAfter(headers: HeaderLike | undefined, nowMs: number): number | null {
  if (!headers) return null;
  const ms = headers.get("retry-after-ms");
  if (ms !== null && ms.trim() !== "" && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
  const v = headers.get("retry-after")?.trim();
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

export interface RetryInput {
  provider: AsrProviderId | null;
  /** Attempts already made on this endpoint (1 after the first failure). */
  attempt: number;
  status?: number;
  body?: string;
  headers?: HeaderLike;
  error?: unknown;
  nowMs: number;
}

export function decideRetry(i: RetryInput): RetryDecision {
  if (i.provider !== "external") return { retry: false, reason: "local provider: no retries" };
  const what = i.status !== undefined ? `HTTP ${i.status}` : "network error";
  const transient =
    i.status !== undefined ? isRetryableStatus(i.status, i.body) : isRetryableNetworkError(i.error);
  if (!transient) return { retry: false, reason: `${what} is not transient` };
  if (i.attempt >= ASR_MAX_ATTEMPTS) return { retry: false, reason: `${what}: ${i.attempt} attempts used` };
  const kind =
    i.status === undefined ? "network" : i.status === 429 ? "rate_limited" : i.status === 408 ? "timeout" : "server_error";
  const asked = parseRetryAfter(i.headers, i.nowMs);
  if (asked !== null) {
    if (asked > ASR_MAX_RETRY_WAIT_MS) {
      const detail = `server asked to retry after ${Math.ceil(asked / 1000)}s, over the ${ASR_MAX_RETRY_WAIT_MS / 1000}s cap`;
      return { retry: false, reason: `${what}: ${detail}`, detail };
    }
    return { retry: true, delayMs: asked, reason: `${what}, Retry-After ${(asked / 1000).toFixed(1)}s`, kind };
  }
  return { retry: true, delayMs: backoffDelayMs(i.attempt), reason: `${what}, backoff`, kind };
}
