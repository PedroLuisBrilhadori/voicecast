/**
 * ASR client — health, model status and file transcription with endpoint
 * failover (voice asr_router pattern). WHICH endpoints/model/key is decided by
 * the pure resolver src/shared/asr-provider.ts (settings.json + env; env wins);
 * HOW to talk to them (voicecast vs openai shape: request building, response
 * mapping, failover) is the pure src/shared/asr-adapters.ts. This file only
 * supplies the real fetch, ffmpeg and the settings read. A refused config (e.g. provider
 * external with no URL) fails fast with the resolver's message — no silent
 * fallback to the local service.
 */
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetchModelStatus, probeHealthOnce, type AsrDeps, type Transcript } from "../shared/asr-adapters";
import { transcribeAudio } from "../shared/asr-chunking";
import {
  asrSpanEndAttributes,
  asrSpanStartAttributes,
  createAsrRecorder,
  recordAsrTranscription,
} from "../shared/asr-telemetry";
import { resolveAsrProvider, type AsrProviderConfig } from "../shared/asr-provider";
import { readSettings } from "../shared/settings";
import { resolveFfmpeg, runFfmpeg } from "./ffmpeg";
import { logError, logInfo } from "./logging";
import { appDataDir } from "./storage";
import { counter, histogram, withSpan } from "./telemetry";

// Transcript types live in the pure adapter layer; re-exported for callers.
export type { AsrSegment, AsrWord, Transcript } from "../shared/asr-adapters";

/** Real I/O for the pure adapters (fetch looked up per call so tests can stub it). */
const deps: AsrDeps = {
  fetch: (url, init) => fetch(url, init),
  log: (m) => logInfo(m),
  sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
};

/** Effective ASR config right now (re-read on every call: settings edits apply
 *  without a restart). The single impure entry to the resolver — asr-host.ts
 *  reads it from here too. */
export function currentAsrConfig(): AsrProviderConfig {
  const cfg = resolveAsrProvider(readSettings(appDataDir()), process.env);
  logConfigChange(cfg);
  return cfg;
}

let lastLoggedConfig = "";
/** Logs the resolved config once per change (never the key). */
function logConfigChange(cfg: AsrProviderConfig): void {
  const summary = JSON.stringify([
    cfg.provider,
    cfg.providerSource,
    cfg.api,
    cfg.endpoints.map((e) => e.name),
    cfg.model,
    cfg.modelSource,
    cfg.language,
    Boolean(cfg.apiKey),
    cfg.error,
    cfg.warnings,
  ]);
  if (summary === lastLoggedConfig) return;
  lastLoggedConfig = summary;
  if (cfg.error) {
    logError(`ASR config: REFUSED — ${cfg.error}`);
  } else {
    logInfo(
      `ASR config: provider=${cfg.provider} (${cfg.providerSource}) api=${cfg.api} (${cfg.apiSource}) model=${cfg.model ?? "server default"} ` +
        `(${cfg.modelSource}) language=${cfg.language ?? "backend default"} endpoints=[${cfg.endpoints.map((e) => e.name).join(", ")}]` +
        (cfg.provider === "external" ? ` key=${cfg.apiKey ? "yes" : "no"}` : ""),
    );
  }
  for (const w of cfg.warnings) logInfo(`ASR config: warning — ${w}`);
}

/** Waits for the host to come up before giving up (spawn warmup: the port opens
 *  within seconds; model loading continues in the background on the service). */
export async function asrHealth(opts?: {
  waitMs?: number;
}): Promise<{ ok: boolean; source?: string; error?: string }> {
  const cfg = currentAsrConfig();
  // refused config: no point waiting for a backend that will never be called
  if (cfg.error) return { ok: false, error: cfg.error };
  const deadline = Date.now() + (opts?.waitMs ?? 0);
  for (;;) {
    const h = await probeHealthOnce(cfg, deps);
    if (h.ok) return h;
    if (Date.now() >= deadline) return { ok: false };
    await new Promise((res) => setTimeout(res, 1000));
  }
}

/** Model status on the ASR (/v1/model-status) — used to show in the bar
 *  WHY the first transcription after boot is slow (model load on the
 *  GPU). Fail-soft: null when the service doesn't respond. */
export async function asrModelStatus(): Promise<{
  loaded: boolean;
  expectedLoadS: number;
} | null> {
  return fetchModelStatus(currentAsrConfig(), deps);
}

/** Extracts session mp4 audio to 16k mono wav (uniscraper/asr.ts pattern). */
async function extractWav(mp4: string): Promise<string> {
  const wav = path.join(tmpdir(), `voicecast-${path.basename(mp4, ".mp4")}.wav`);
  const ff = await resolveFfmpeg();
  await runFfmpeg(ff, ["-y", "-i", mp4, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav]);
  return wav;
}

/** Transcribes audio bytes (webm/opus, wav…) with the configured adapter
 *  (voicecast /v1/transcribe or openai /v1/audio/transcriptions), failover in
 *  order; over the api's upload cap the wav is chunked and stitched back. */
export async function transcribeBuffer(buf: Buffer, filename: string): Promise<Transcript> {
  const cfg = currentAsrConfig();
  const audio = { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), filename };
  // telemetry: the pipeline reports, the pure recorder summarizes, we emit (asr-telemetry.ts)
  const rec = createAsrRecorder(cfg);
  const t0 = Date.now();
  return withSpan("asr.transcribe", asrSpanStartAttributes(cfg, audio.bytes.length), async (span) => {
    let ok = false;
    try {
      const t = await transcribeAudio(cfg, audio, { ...deps, observe: rec.observe });
      ok = true;
      return t;
    } finally {
      try {
        const summary = rec.finish({ ok }, Date.now() - t0);
        span.setAttributes(asrSpanEndAttributes(summary));
        recordAsrTranscription({ counter, histogram }, summary);
      } catch (e) {
        logError("ASR telemetry failed (ignored):", e); // never masks the transcription result
      }
    }
  });
}

/** Transcribes any audio/video file: extracts 16k wav via ffmpeg and sends it. */
export async function transcribeAudioFile(file: string): Promise<Transcript> {
  const wav = await extractWav(file);
  try {
    return await transcribeBuffer(fs.readFileSync(wav), path.basename(wav));
  } finally {
    fs.rmSync(wav, { force: true });
  }
}

/** Transcribes the session mp4 (configured adapter, endpoint failover). */
export async function transcribeSession(mp4: string): Promise<Transcript> {
  return transcribeAudioFile(mp4);
}

export function logAsrError(e: unknown): void {
  logError("ASR:", e);
}
