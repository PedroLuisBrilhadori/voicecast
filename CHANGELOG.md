# Changelog

## [Unreleased] - 2026-11-27

### Added

- **Pluggable ASR provider**: `src/shared/asr-provider.ts` (pure) resolves
  provider (`local` | `external`), endpoints, model and whether we host, from
  settings.json (`asrProvider`, `asrUrls`, `asrModel`, `asrApiKey`) + env
  (`VOICECAST_ASR_PROVIDER`, `VOICECAST_ASR_URLS`, `VOICECAST_ASR_KEY`,
  `VOICECAST_ASR_MODEL`, `VOICECAST_ASR_PORT`). Env wins per field;
  `external` without a URL is refused (no fallback to local); without a key it
  warns. `asr.ts` and `asr-host.ts` both read from it; `AsrHostStatus` gains
  `provider`, `providerSource`, `model`, `modelSource`, `endpoints`, `hasKey`,
  `error`, `warnings`. Headless check: `pnpm run verify:asr-provider`.
- **OpenAI-style ASR backends**: new `api` field on the external config
  (`asrApi` / `VOICECAST_ASR_API`: `voicecast` | `openai`). `openai` posts
  multipart to `/v1/audio/transcriptions` (`model` in the form,
  `response_format=verbose_json`, word+segment granularity; health via
  `/v1/models`) and maps verbose_json to `Transcript` (ISO language, trimmed
  texts, rounded times). Pure request building / response mapping / failover
  in `src/shared/asr-adapters.ts` with an injected fetch. Word timings are never
  synthesized: no words → empty `words`, consumers fall back to segment
  timings (`speechInRange`). `Transcript.wordConfidence` says what `p` means
  (`word` | `segment` | `none`). `AsrHostStatus` gains `api`, `apiSource`.
- **ASR language setting**: `asrLanguage` / `VOICECAST_ASR_LANGUAGE` (env
  wins), resolved in the pure layer and applied to both shapes, sent only when
  set: voicecast `?language=` (plus an empty `initial_prompt` for non-`pt`, so
  the service's Portuguese prompt doesn't prime other languages), openai form
  `language` (omitted for `auto`). Unset changes nothing. Unknown values are
  refused. Language table moved to `src/shared/asr-languages.ts`.
  `AsrHostStatus` gains `language`, `languageSource`.
- **Long-audio chunking**: uploads over the api's cap (`maxUploadBytes`,
  openai 24 MB; voicecast none) are split into equal windows overlapping by
  6 s, transcribed in order and stitched into one `Transcript` (offset
  timestamps, seam at a natural break, later chunk resumed at the same word,
  junction dedupe). Pure in `src/shared/asr-chunking.ts`; PCM wav is sliced
  in-process. Any failing chunk fails the transcription. `AsrHostStatus`
  gains `maxUploadBytes`.
- **Retries for transient ASR failures** (external provider): 408/429/5xx
  (minus the permanent 5xx and OpenAI `insufficient_quota`) and connection
  resets retry the same endpoint up to 3 attempts before failing over, waiting
  the server's `Retry-After`/`retry-after-ms` when sent (not waited above 60 s
  → fail over) or the host supervisor's `backoffDelayMs` (5 s, 10 s). Pure
  policy in `src/shared/asr-retry.ts`; the wait is injected (`AsrDeps.sleep`).
- **Parallel chunks**: long audio is transcribed 3 chunks at a time (pure
  scheduler `src/shared/asr-scheduler.ts`), results stitched by window index
  (identical to the sequential result). Every request attempt takes a slot
  from a shared request limit; a 429 closes a gate for the server's delay and
  drops the rest of the transcription to one request at a time. A failing chunk
  cancels its in-flight siblings; telemetry keeps the first failure as the
  cause and doesn't count aborted attempts. Span gains `asr.parallel.{cap,peak,holds}`.
- **ASR telemetry**: each transcription emits an `asr.transcribe` span
  (start attrs + end attrs: outcome, error_kind, chunks, attempts, retries,
  failovers, bytes, audio seconds, endpoint position/host) and metrics
  `voicecast_asr_{transcriptions_total, transcription_seconds, audio_seconds,
  chunks_total, uploaded_bytes_total, retries_total, failovers_total}` with
  closed-set labels only (never URL/key/model/host). Pure recorder in
  `src/shared/asr-telemetry.ts` fed by `AsrDeps.observe`; `withSpan` now hands
  the block a `SpanHandle.setAttributes` and `span-end` carries attrs. Default
  endpoint names no longer include the URL's `?query`.
- **ASR setup check**: `pnpm run check:asr -- [FILE] [--json] [--duration S]
  [--price-per-min USD] [--settings-dir DIR]` and `voicecast --check-asr[=FILE]`
  print the resolved provider/api/endpoints/model/language (with sources),
  hosting, warnings, and for a file its uploads (chunks) and a rough cost. No
  network, key never printed. Exit 0 ok (warnings allowed) / 1 refused config,
  invalid settings.json or unanalyzable audio / 2 usage. Pure report in
  `src/shared/asr-check.ts`, thin runner `src/main/asr-check.ts`; backend
  install paths moved to `src/shared/asr-backend-paths.ts` (shared with the host).
- **[w2]** Dataset JSONL export: the voice corpus as fine-tuning JSONL, exactly
  one line per id with `text` (training target) vs `raw_text` (ASR) and
  `label_kind` (`null`/`corrected`/`confirmed`/`invalid`) decided by comparing
  text, never by `n_edits`. Same id on several days → newest day wins (parity
  with `getDatasetItem`), older copies counted in `duplicates`. Pure transform in
  `src/shared/dataset-export.ts`; reachable via `voicecast --export-dataset=OUT.jsonl`,
  IPC `dataset:export-jsonl` and `pnpm run export:dataset`; headless check
  `pnpm run verify:dataset-export`. Schema and rules: README "Dataset export".
- **[w2]** Dataset export date window: `--since`/`--until YYYY-MM-DD`
  (inclusive) on the CLI, `--export-dataset=` and the `dataset:export-jsonl`
  request (`since`/`until`), filtering on the corpus day dir after
  newest-day-wins; dropped ids counted in the new `outOfWindow` stat
  (`files = items + duplicates + unreadable + outOfWindow`).

### Changed

- The ASR client now honors `VOICECAST_ASR_PORT` (it used to always call
  `:8701` while the host listened on the configured port).
- Turning the transcription switch off no longer respawns the local service
  ~5s later (the child's exit was scheduling a respawn).
- With an external provider, F9 / explicit transcription no longer re-enables
  the local model.
- Agent context (`buildContext`): speech no longer disappears for transcripts
  without word timings — it falls back to segment timings, then (unranged) to
  the plain text. Old/fake-hook dictations with text but no words now show
  their speech too.
- ASR HTTP errors now include the server's message (truncated, key scrubbed)
  and explain 413 (upload too large).
- **[w2]** Dataset export failures now carry `kind: "invalid-request" | "failed"`;
  on the command line an invalid request (bad output path, malformed date, …)
  exits **2** instead of 1 — 1 is now only for exports that couldn't run.

## [Unreleased] - 2026-10-22

### Added

- **Transcription model switch**: settings.json `asrHost` (panel →
  🗣 transcription, IPC `asr:host-get`/`asr:host-set`) toggles the local ASR
  host on/off — switching it off at runtime immediately kills the python
  service (GPU freed) and booting with the switch off doesn't load the model.
  Pure decision logic in `asr-host-logic.ts` (`asrSwitch`); env
  `VOICECAST_ASR_HOST=0` still overrides everything.

## [Unreleased] - 2026-09-23

### Added

- **[m2]** Editor phase B — multi-segment: named excerpts persisted in `meta.json`
  (pure engine `src/shared/segments.ts`, sanitized in the main process), visual
  timeline in the player, editable list (rename/✂ clip/▶ play/✕), **export cut**
  (concatenates all segments into a single mp4, `clips/corte-<N>seg.mp4`) and
  the list of existing clips in the editor (phase A recorded but didn't list
  them). `buildContext` gains the `Trechos` (Excerpts) section with each
  segment's speech + the clip/cut path. Telemetry: `voicecast_cuts_total` and
  `voicecast_cut_seconds`.

## [Unreleased] - 2026-09-22

Window: 2026-09-19 → 2026-09-22. From zero to v2: Electron foundation, full
capture (screen/window/region) + post-production, absorption of the
voice-dictation (F9 dictation, own ASR) and on-screen annotations.

### Added

- **[m0]** Electron foundation: Ctrl+F9 global shortcut, typed IPC, storage layout, CI and WSL→Windows dev loop (3c4de4c)
- **[m1]** Full session capture: picker (screen/window/region), selection overlay, REC bar and session pipeline (e23ad1a)
- **[m2]** Post-production: ASR transcription, synced editor, clips, screenshots, library and context for ZCode (bf6a70d)
- **[v2]** F9 dictation inside voicecast, with ownership coordination with the daemon (issues #1, #2) (41c6913)
- **[v2]** Elaborated history: dictation persists as an audio session + library with full-text search (fa02415)
- **[v2]** OTel telemetry (voice v2 parity) + "transcribing…" feedback in the dictation bar (01def3f)
- **[jev]** MVP Stage 2: F9 routes before pasting + sessions with `meta.jev` (113bcff)
- **[an]** On-screen annotations (laser/brush/eraser/undo) + burned-in screenshots (AN.1/AN.2) (aac37fd)
- **[an]** Standalone annotation panel: Ctrl+Alt+H global opens the panel outside a session; recording/dictation adopt the open panel, preserving pre-REC strokes (4afef1a)
- **[an]** Extra shortcut Ctrl+Alt+X clears the annotations, alongside Ctrl+Alt+C (c1445a0)
- **[asr]** voicecast hosts its own transcription backend — end of the voice-dictation dependency (38fcc5c)
- **[tel]** OTel metrics truly alive (lazy core in `shared/telemetry-core.ts`) + start instrumentation: `session_starts_total`, `session_start_seconds{stage}`, spans `session.start`/`recorder.load`/`recorder.open`/`sources.list` and Grafana dashboard `voicecast` (in unidocs)
- **[tel]** REC bar opens instantly ("preparando captura…" ["preparing capture…"] with `arming`) and the session clock becomes the real `recorder.start()` — timer/duration/markers match the mp4 and the transcript

### Changed

- **[an]** Annotation palette on demand: REC and dictation no longer open the palette (hidden by default; `Ctrl+Alt+H` shows it) — the overlay stays alive in pass-through, with D6/D7 screenshots, Ctrl+Alt+P and hotkeys intact; the standalone panel and `--anoui` keep the palette visible (maintainer's review of D2)
- **[docs]** v2 vision: voicecast absorbs the voice-dictation (maintainer's decision) (fa66a4a)
- **[docs]** On-screen annotation plan (laser/brush/eraser/undo, screenshot in transcription mode) with decisions confirmed by the maintainer: WYSIWYG, shortcuts, fixed palette, screenshot in both modes, laser persisting its path in `annotations.jsonl` and automatic burned-in screenshot when annotating in transcription-only mode (306945b, d4409e3, 86d2b7e, cde5b77)
- **[ci]** pnpm version now comes from `packageManager` in `package.json` (21c4d5f)

### Fixed

- **[v2]** F9 ownership with heartbeat TTL — end of the double F9 on the transition (4a7b059)
- **[v2]** Pasting via the daemon's `paste_into_focused` (proven code, in place of SendKeys) (7efc223)
- **[an]** Agent-driven UI validation: 3 bugs fixed + eraser slack (df12a11)
- **[an]** Demands from the 0933 video: visible mouse on the laser, movable palette, overlay no longer gets stuck; hide palette + screenshot button on the palette (a501b1a)
- **[an]** Palette truly hidden — JSX ignored the `palHidden` state (button/shortcut changed the state, but the palette kept rendering) (8b71f73)
- **[tel]** Inert metrics bug: counters/histograms created at module-load captured a `null` meter (init is 3s after ready) and never recorded — only the spans were being emitted

### Removed

- **[recorder]** Debug instrumentation of recorder chunks (hex) (af34a54)
