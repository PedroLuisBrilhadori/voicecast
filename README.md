# voicecast

Context sessions: you talk and show your screen — voicecast records **voice + video**
locally, transcribes with the local ASR engine (faster-whisper served at `127.0.0.1:8701`)
and turns the session into **references consumable by coding agents**
(named excerpts, screenshots, transcripts with timestamps, ready-to-paste context).

Everything is 100% local by default (nothing leaves the machine). Only if you
explicitly pick an **external ASR provider** does audio go to the endpoint you
configured — see [ASR provider](#asr-provider).

**Who it's for:** developers who work with coding agents
(Claude Code, ZCode, Copilot...) and need to explain context live —
demonstrating a bug on screen, dictating a requirement, showing a behavior —
and want it to turn into reusable material (transcript, screenshots, clips)
without manual copy/paste.

## How it works

1. **Record** — a global shortcut opens the picker: full screen, window, or region.
   Floating REC bar, ffmpeg pipeline (fMP4 → MP4).
2. **Transcribe** — when the recording stops, the bundled ASR backend
   (faster-whisper + FastAPI, GPU when available) generates the transcript
   with per-word timestamps.
3. **Edit** — editor synced with the player: named excerpts, exported cuts,
   screenshots, clickable transcript correction.
4. **Consume** — "copy context" builds a block with the transcript, excerpts,
   file paths, and screenshots, ready to paste into your conversation with the agent.

Also included: **voice dictation** (F9, pastes directly into the focused app),
**on-screen annotations** (laser/brush/eraser overlaid on the recording), and a
searchable full-text session **library**.

## Stack

- **Electron** (main: windows, capture, ffmpeg, typed IPC; renderer: React 19 + Vite + TS)
- **ffmpeg** for recording/remux/cuts
- **Python** (faster-whisper + FastAPI) in the ASR backend vendored at `asr-backend/`
- **OpenTelemetry** optional (OTLP HTTP metrics/traces)
- Tests: **Vitest** (IPC contract, paths, session layout, pure engines)

> **About the ASR:** the `asr-backend/` is a **transcription engine that runs
> locally, on the user's machine** — voicecast is not (and does not intend to be)
> an AI-serving product: it does not serve models to third parties, does not host
> remote inference, and does not send anything off the machine. The engine is an
> implementation detail: the roadmap includes a **pluggable** transcription
> provider (another local model, or an API of the user's choice).

## Running

Requirements: Node 22+, pnpm 10, ffmpeg on PATH, Python 3.11+ with CUDA
(optional — without a GPU the ASR runs on CPU, which is slower).

```bash
pnpm install          # (--ignore-workspace if you're inside a pnpm workspace)
pnpm build            # main + preload + renderer

# Linux (Arch/KDE Wayland — current dev machine)
scripts/setup-asr-backend.sh   # installs the ASR backend (once)
scripts/run-linux.sh           # starts the app (VOICECAST_OZONE=wayland for native mode)

# Windows (legacy, WSL era — build in WSL, run on the host)
pnpm dev:win
```

Shortcuts: **Ctrl+F9** panel · **Ctrl+Shift+F9** record full screen ·
**F9** dictation · **Ctrl+Alt+H** annotation panel.
On KDE Wayland, global shortcuts require a manual binding in the KCM
(`kcm_keys`) — the app registers them, but KWin won't bind them on its own.

### Data

Sessions live in Electron's userData, one folder per session
(`sessions/YYYY-MM-DD/<hhmm-hash>/` with `session.mp4`, `meta.json`,
`transcript.json`, `clips/`, `frames/`, `thumbs/`):

- Linux: `~/.config/voicecast/sessions/`
- Windows: `%APPDATA%\voicecast\sessions\`

Settings live in `settings.json` next to it (e.g. `asrHost` toggles the
ASR backend at runtime, freeing up the GPU; `asrProvider`/`asrUrls`/`asrModel`/
`asrApiKey` pick the ASR — see below).

## ASR provider

Which ASR voicecast talks to is resolved in one pure module,
`src/shared/asr-provider.ts` (settings + env in → provider, endpoints, model,
"do we host" out). The client (`src/main/asr.ts`) and the host supervisor
(`src/main/asr-host.ts`) both read from it.

| provider | what it is | hosted by voicecast? |
|---|---|---|
| `local` (default) | the vendored faster-whisper service on `127.0.0.1:<port>` | yes, unless the switch is off (`asrHost:false` / `VOICECAST_ASR_HOST=0`) |
| `external` | one or more remote endpoints, failover in list order, optional `Authorization: Bearer <key>`; their HTTP shape is the `api` below | never |

The **api** (adapter) is a separate field, not a provider value: provider says
*who runs it*, api says *what it speaks*. Request building and response mapping
are pure, in `src/shared/asr-adapters.ts`.

| api | request | health | model status |
|---|---|---|---|
| `voicecast` (default; the only shape `local` speaks) | `POST /v1/transcribe[?model=]`, multipart `file` | `GET /health` | `GET /v1/model-status` |
| `openai` | `POST /v1/audio/transcriptions`, multipart `file` + `model` + `response_format=verbose_json` + `timestamp_granularities[]=word,segment` | `GET /v1/models` (must be 2xx) | none |

For `openai` the URL may be the server root or already end in `/v1`
(`https://api.openai.com/v1` works). The model defaults to `whisper-1`, the only
OpenAI model that returns `verbose_json`; `gpt-4o*-transcribe` only return plain
`json` and get a config warning. OpenAI-compatible servers (speaches, LocalAI,
vLLM…) need their own model name in `asrModel`/`VOICECAST_ASR_MODEL`.

`verbose_json` → `Transcript`: language names become ISO codes (`portuguese` →
`pt`), texts are trimmed and times rounded like our service. **Word timings are
never synthesized**: if the server returns no `words`, `words` stays empty and
consumers fall back to **segment** timings (`speechInRange` in
`src/shared/segments.ts` — the agent context uses it), then to plain text.
OpenAI has no per-word probability, so each word's `p` is its segment's
`exp(avg_logprob)` and the transcript carries `wordConfidence: "segment"`
(`"word"` = real per-word probability from our service, `"none"` = no signal,
`p = 1`).

**Env wins over settings, field by field** (same rule as `VOICECAST_ASR_HOST=0`):

| field | resolution order |
|---|---|
| provider | `VOICECAST_ASR_PROVIDER` → `VOICECAST_ASR_URLS`/`VOICE_ASR_URLS` set ⇒ `external` → `asrProvider` → `local` |
| api (external) | `VOICECAST_ASR_API` → `asrApi` → `voicecast` |
| URLs (external) | `VOICECAST_ASR_URLS` → `VOICE_ASR_URLS` → `asrUrls` (`"url"` or `"name\|url"`) |
| key (external) | `VOICECAST_ASR_KEY` → `asrApiKey` |
| model | `VOICECAST_ASR_MODEL` → `VOICE_ASR_MODEL` (local only) → `asrModel` → `large-v3-turbo` (local) / server default (external voicecast) / `whisper-1` (external openai) |
| port (local) | `VOICECAST_ASR_PORT` → `8701` |
| language | `VOICECAST_ASR_LANGUAGE` → `asrLanguage` → *not set* |

Setting only `VOICECAST_ASR_URLS` behaves exactly as before (external, no
hosting). A model is only sent on the wire (`?model=`) when one was chosen
explicitly; the default keeps the service's own default.

**Long recordings** are chunked only when the upload exceeds the api's cap
(`maxUploadBytes`: `openai` 24 MB ≈ 12.5 min of 16 kHz wav; `voicecast` has no
cap, so our service always gets the whole file and whisper keeps its full
context). The pure logic is `src/shared/asr-chunking.ts`:

- **planner**: duration + size in → the fewest *equal* windows that each fit,
  overlapping by 6 s (equal so there's never a tiny trailing chunk; overlap so
  no word is lost to a cut through it). 1 h → 5 chunks of ~12.5 min.
- **cut**: byte slicing of the PCM wav (sample-exact; no extra ffmpeg pass).
- **merge**: offsets each chunk by its window start; at each seam cuts the
  earlier chunk at a natural break inside the overlap, away from both edges
  (its segment boundary, else its widest word pause), resumes the later chunk
  at the *same word* (matched by text within ±1 s, since the two chunks time
  it differently), then drops any word both sides still kept.
- chunks run **3 at a time** (`src/shared/asr-scheduler.ts`); results are kept
  by window index, so the stitched transcript is identical to a one-at-a-time
  run. Two limits: ≤ 3 chunks in progress (memory: each holds a ~24 MB slice)
  and a request limit every attempt — retries included — must get a slot from.
- **429 → hold back**: the transcription's gate closes for the server's
  `Retry-After` (else the backoff) — nothing is sent meanwhile — and the rest
  of that transcription goes one request at a time (no ramp-up: each probe
  would cost a 24 MB upload and one of a chunk's 3 attempts). 5xx/network
  errors don't close the gate.
- **any failing chunk fails the whole transcription** (retryable), never a
  transcript with a hole; in-flight sibling requests are cancelled.

**Transient failures** (external provider only) retry the *same* endpoint
before failing over. Pure policy in `src/shared/asr-retry.ts`:

| | |
|---|---|
| retried | 408, 429, 5xx except 501/505/506/508/510/511; connection reset / broken socket |
| not retried | other 4xx, OpenAI 429 `insufficient_quota` (billing), refused connection / DNS (fail over now), our own 10-min request timeout |
| attempts | 3 per endpoint (then the next endpoint gets its own 3) |
| delay | server's `retry-after-ms` / `Retry-After` (seconds or HTTP-date) when sent, else the host supervisor's backoff (`backoffDelayMs`: 5 s, 10 s) |
| Retry-After > 60 s | not waited: fail over immediately (the error says so) |

The local provider doesn't retry: our service's 5xx are permanent (missing
model, CUDA libs) or already waited server-side (503 "model loading" after
180 s). Health/model-status probes don't retry either. With chunking, each
chunk retries independently.

**Language** is one setting for every backend, sent **only when set**. Unset,
requests are byte-identical to before and each backend keeps its own default:
our service transcribes Portuguese with its Portuguese initial prompt
(`VOICE_ASR_LANGUAGE`), OpenAI auto-detects, which is unreliable on short
dictations, so set `asrLanguage` if you use `openai`. Values: an ISO code, a name or
a locale (`pt`, `portuguese`, `pt-BR` → `pt`), or `auto` to force
auto-detection everywhere.

| language | voicecast request | openai request |
|---|---|---|
| not set | unchanged (service default: `pt` + Portuguese prompt) | unchanged (auto-detect) |
| `pt` | `?language=pt` | form `language=pt` |
| other code, e.g. `en` | `?language=en&initial_prompt=` (empty prompt switches off the Portuguese priming) | form `language=en` |
| `auto` | `?language=auto&initial_prompt=` | no `language` field |

**Misconfiguration is refused, never silently downgraded:** `external` with no
valid URL (or an unknown provider/api/language value, or `api=openai` while no
provider was chosen) hosts nothing, makes no request, and
every transcription fails with the reason (also in the panel status, `error`).
It does **not** fall back to the local model. (An *explicit* `provider=local`
simply ignores the api field, with a warning.) `external` without a key works
with a warning (keyless LAN boxes are a normal setup); a 401/403 names the key
variable. The key never reaches the renderer (`hasKey` only) or the logs, and
`asrApiKey` is stored in plain text in `settings.json`, so prefer
`VOICECAST_ASR_KEY` on shared machines.

### Telemetry

Every transcription emits one `asr.transcribe` span and a few metrics (OTLP
via the existing telemetry worker; nothing if the collector is off). The
pipeline reports what happened through `AsrDeps.observe`; the pure recorder
in `src/shared/asr-telemetry.ts` summarizes it; `asr.ts` only emits.

| metric | type | labels |
|---|---|---|
| `voicecast_asr_transcriptions_total` | counter | provider, api, outcome, error_kind, chunked |
| `voicecast_asr_transcription_seconds` | histogram | provider, api, outcome |
| `voicecast_asr_audio_seconds` | histogram | provider, api |
| `voicecast_asr_chunks_total` | counter | provider, api |
| `voicecast_asr_uploaded_bytes_total` | counter | provider, api (retries re-upload, so they count) |
| `voicecast_asr_retries_total` | counter | provider, api, reason |
| `voicecast_asr_failovers_total` | counter | provider, api |

**Labels are closed sets only** (anything else becomes `unknown`/`other`):
provider `local|external`, api `voicecast|openai`, outcome `ok|failed|refused`,
error_kind `none|refused|auth|rate_limited|too_large|client_error|server_error|timeout|network|bad_response|not_splittable|other`,
chunked `true|false`, reason `rate_limited|server_error|timeout|network`.
**Never a label**: URL, endpoint name (its default is the URL), key, model
(free text, can be a local path), language, file names, error text.

The **span** carries the per-trace detail: model (local paths masked as
`local-path`), language, endpoint *position* and *host* (no path/query),
attempts/retries/failovers/chunks, bytes, audio seconds, `has_key`. A failed
transcription's error is recorded on the span like every `withSpan`; it names
the endpoint by its label, or scheme+host+path when unlabeled (the default
name never includes the `?query`, and the key is scrubbed from server messages).

### Checking the setup

Resolves the config and prints what the app *would* do: provider, api,
endpoints, model, language (each with its source: env/settings/default),
whether we host, warnings. Given an audio file it also shows the uploads
(chunks) and a rough cost. No app, no window, **no network**: nothing is
probed, only resolved. The API key is never printed.

```bash
pnpm run check:asr                              # settings from the app's data dir
pnpm run check:asr -- session.mp4               # + uploads and cost for this file
pnpm run check:asr -- rec.wav --json            # machine-readable
pnpm run check:asr -- a.mp4 --duration 2832 --price-per-min 0.004 --settings-dir ./cfg
voicecast --check-asr[=FILE] [--json]           # same report, from the installed app
```

| exit | meaning |
|---|---|
| 0 | OK — may print warnings (no key, key over http, ignored/wrong-typed settings, local backend not installed…) |
| 1 | **hard error**: the config is refused · `settings.json` isn't valid JSON (the app silently ignores the whole file) · the audio file can't be analyzed |
| 2 | usage: bad flag/value, audio file not found |

Durations: wav from its header; other formats via `ffmpeg -i` (or `--duration`).
Uploads are sized as the 16 kHz mono wav the app actually sends. Cost: `$0` for
local; OpenAI list price (per model, dated — verify) only for `api.openai.com`;
otherwise pass `--price-per-min`. Overlap and retries are billed.

```bash
pnpm run verify:asr-provider   # resolver + adapters + chunking + retries + check + wiring (mocked electron/fetch/spawn; no network, no python)
```

## Dataset export

The voice dictation corpus (`transcriptions/YYYY-MM-DD/<id>.json` + `raw/…wav`
under `VOICECAST_DATASET_DIR`, falling back to
`%LOCALAPPDATA%\voice-dictation\datasets`) can be exported as **JSONL for
fine-tuning**. The corpus is only read — it is never modified.

Output: **exactly one line per corpus id**, oldest first (day, then file
name), UTF-8, newline-terminated; an empty export is an empty file. The file is
written atomically (tmp + rename), must end in `.jsonl`, and may not live
inside the corpus root.

### Record schema

| key | type | meaning |
|---|---|---|
| `id` | string | corpus item id (`HHMMSS-hash8`), equal to its file name |
| `day` | string | day directory the record came from (`YYYY-MM-DD`) |
| `ts` | string \| null | item timestamp from the corpus |
| `audio` | string \| null | audio path as stored in the corpus, relative to the root (`\` → `/`) |
| `audio_path` | string \| null | absolute audio path; `null` if missing, absolute, or escaping the root |
| `audio_exists` | boolean | the wav exists at `audio_path` |
| `text` | string | **training target**: the corrected text when `labeled`, otherwise the raw ASR text |
| `raw_text` | string | raw ASR text (the corpus `text`, never modified) |
| `labeled` | boolean | `label_kind` is `"corrected"`, or `"confirmed"` while confirmed reviews count as labels (default) |
| `label_kind` | `null` \| `"corrected"` \| `"confirmed"` \| `"invalid"` | see below |
| `word_diff` | number | word-level edit distance `raw_text` → `text`, computed at export time |
| `n_edits` | number \| null | `n_edits` as recorded in the validation block (informational only) |
| `labeled_by` | string \| null | who wrote the validation block |
| `labeled_at` | string \| null | validation block timestamp |
| `duration_s` | number \| null | audio duration from the corpus |
| `language` | string \| null | ASR language |
| `model` | string \| null | ASR model |
| `source` | string \| null | corpus source (e.g. `dictation`) |

`text` and `raw_text` are whitespace-collapsed. Corpus fields not listed here
(`words`, `edits`, `confidence`, …) are not exported.

### `label_kind` — decided by comparing text, not by `n_edits`

| value | when |
|---|---|
| `null` | unreviewed: no validation block |
| `"corrected"` | `corrected_text` differs from the raw ASR text |
| `"confirmed"` | a reviewer saved without changing anything: `corrected_text` equals the raw text (or the text rebuilt from `words`) |
| `"invalid"` | the validation block is malformed or its `corrected_text` is blank — never a label; the raw text is exported |

Texts are compared after collapsing whitespace only, so case and punctuation
fixes count as corrections. `n_edits` is **not** used: text-mode saves (items
without `words`, and the session editor's full rewrite) always record
`n_edits: 0` even when the text was rewritten, and an unchanged save records
`n_edits: 0` too — it can't tell a correction from a confirmation.

Confirmed reviews count as labels by default (the app shows them as ✓ and the
list's labeled filter includes them). Opt out with `confirmedCountsAsLabel:
false` / `--no-confirmed-label`: confirmed items then get `labeled: false`, but
keep `label_kind: "confirmed"` and their `labeled_by`/`labeled_at`.

### Same id on several days — newest day wins

If `<id>.json` exists under more than one day, the **newest day wins** — the
same rule as `getDatasetItem` (and `writeDatasetCorrection`) in
`src/main/dataset.ts`, so the export carries the copy the app shows and writes
corrections into. The winner is chosen by file name before anything is read;
older copies are dropped unread and counted in `duplicates`. If the winning
file is unusable (unparseable JSON, not an object, an unsafe id, or an `id`
field that doesn't match the file name) the id is **dropped** and counted in `unreadable` — an
older copy is never used instead.

### Date window — `--since` / `--until`

`--since YYYY-MM-DD` and `--until YYYY-MM-DD` (either or both, **inclusive**)
keep only ids whose corpus **day directory** falls in the window — no file is
opened to decide, and files outside the window are never read. The window is
applied **after** newest-day-wins: if an id's newest copy is outside the
window, the id is dropped, even if an older copy is inside. With a window set,
a day directory that isn't a `YYYY-MM-DD` date is outside it. Dates must be
real calendar dates in exactly that format and `since` may not be after
`until`; anything else is an invalid request (exit 2), never ignored.

Stats always satisfy `files = items + duplicates + unreadable + outOfWindow`.

### Running it

```bash
# headless check (tmp fixture corpus; no app, Electron binary, DB or ASR backend)
pnpm run verify:dataset-export

# from the app (built app; no window, prints the result JSON)
scripts/run-linux.sh --export-dataset=/tmp/train.jsonl [--labeled-only] [--no-confirmed-label] \
  [--since YYYY-MM-DD] [--until YYYY-MM-DD]

# standalone, without Electron
pnpm run export:dataset -- --out train.jsonl [--root DIR] [--labeled-only] [--require-audio] \
  [--no-confirmed-label] [--since YYYY-MM-DD] [--until YYYY-MM-DD]
```

Both command-line forms exit **0** on success, **2** for an invalid request
(bad output path, malformed or inverted dates, missing flag value) and **1** when
the export couldn't run (dataset not found, write error). `--since X` and
`--since=X` are equivalent.

`--export-dataset=` runs before the single-instance lock, so it works while
voicecast is already running, and exits before the app's startup (no window,
ASR host, global shortcuts or telemetry). A relative output path resolves against the current
directory.

From the renderer, IPC channel `dataset:export-jsonl`:

```ts
const r = await window.voicecast.exportDatasetJsonl({
  outPath: "/abs/path/train.jsonl", // must be absolute over IPC
  labeledOnly: true,                 // optional, default false
  confirmedCountsAsLabel: true,      // optional, default true
  since: "2026-09-01",               // optional, YYYY-MM-DD, inclusive
  until: "2026-09-30",               // optional, YYYY-MM-DD, inclusive
});
// r: { ok: true, root, out, stats }
//  | { ok: false, kind: "invalid-request" | "failed", error }
```

All three entry points share one runner (`runDatasetExport`) and return the
same result; `stats` counts `files`, `unreadable`, `duplicates`,
`outOfWindow`, `items`, `labeled`, `corrected`, `confirmed`,
`invalidValidation`, `missingAudio` and `exported` (records written after
filters). `--require-audio` is CLI-only.

## Development

```bash
pnpm ci:local   # typecheck + tests + build — the gate for every commit
pnpm test       # vitest
```

The project anatomy (windows, IPC, storage, commit conventions) is in
[AGENTS.md](AGENTS.md); decisions and per-phase reports in [docs/](docs/).

Future work plans: [ROADMAP.md](ROADMAP.md).

## License

[MIT](LICENSE)
