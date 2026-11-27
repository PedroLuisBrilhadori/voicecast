# voicecast

Context sessions: you talk and show your screen — voicecast records **voice + video**
locally, transcribes with the local ASR engine (faster-whisper served at `127.0.0.1:8701`)
and turns the session into **references consumable by coding agents**
(named excerpts, screenshots, transcripts with timestamps, ready-to-paste context).

Everything is 100% local (nothing leaves the machine).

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
ASR backend at runtime, freeing up the GPU).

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
