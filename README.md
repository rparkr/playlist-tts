# Playlist TTS

Organize web pages, PDFs, and YouTube videos into playlists and listen to
them with text-to-speech — highlighting follows along, tapping any sentence
starts playback there, and your place + voice/speed choices are remembered
across reloads.

Playlist TTS is a progressive web app. The static PWA (hosted on GitHub
Pages) runs fully offline after first load: library, playback state, and
pregenerated audio live in IndexedDB/LocalStorage on your device. An
optional small FastAPI server complements it for CORS-blocked fetching,
YouTube transcripts, and fast batch audio generation.

## Features

- **Listen to the web, PDFs, and videos** — add by URL (articles, arXiv-style
  PDFs, YouTube), upload Markdown/text/PDF/image files (parsed on-device
  with LiteParse WASM OCR — scanned PDFs included), or paste text.
- **Sentence-level playback** — spoken units are sentences (≤ ~50 words);
  the active sentence highlights and auto-scrolls (pause by scrolling
  yourself, resume with the chip). Tap any sentence to start there.
- **Three speech engines** — the device voice (SpeechSynthesis, default),
  on-device Phonon WASM (streams with prefetch), and pregenerated batch
  audio files (server `ptts` or on-device; these keep playing with the
  screen locked on Android).
- **Playlists** — multiple playlists, drag-to-reorder, rename, delete,
  auto-advance between items, section skip (from Markdown headings),
  per-item and whole-playlist time-left estimates that learn your actual
  speaking rates.
- **Search** everything (titles, text, playlist names) with BM25/fuzzy via
  MiniSearch.
- **Code-aware narration** — code blocks display in full but are read as
  their comments/docstrings only; markup (link URLs, hashtags, emphasis)
  is never spoken.
- Dark mode by default, light-mode toggle, installable PWA, mobile-first.

## Quick start

```bash
bun install
bun run dev        # http://localhost:5173
```

Open it, and the seeded “Getting started” article explains the basics.
Tap a sentence anywhere to hear how seek-by-tap works.

### Optional companion server

The PWA works entirely on-device. For URL fetching, YouTube, server
batch audio, and optional server-side PDF parsing (Settings toggle, off by
default; the server's `pdf` extra), run the server
([`server/README.md`](server/README.md)):

```bash
cd server
uv sync --extra batch
uv run uvicorn app.main:app --port 8000
```

Then in the app: **Settings → Server URL** → `http://localhost:8000`
(and **Test connection**). If you host the server anywhere public, set
`PLAYLIST_TTS_TOKEN` there and paste the same token into Settings.

## Deploying the PWA (GitHub Pages)

Pushing to `main` runs
[`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml),
which builds the app under your repository's subpath and deploys it to
Pages. One-time setup: repository **Settings → Pages → Source: GitHub
Actions**.

Note: GitHub Pages cannot send COOP/COEP headers, so Phonon TTS runs
single-threaded there (the library falls back automatically). If you
self-host the PWA somewhere you control headers, Phonon gets faster.
See `server/README.md` for deploying the server to Cloud Run.

## Development

```bash
bun run dev        # vite dev server
bun run check      # svelte-check (types)
bun run test       # vitest unit tests (segmentation/spoken-text rules)
bun run build      # production build into dist/

cd server
uv run pytest      # server tests (network/TTS mocked)
uv run ruff check .
```

Layout:

- `src/lib/` — storage (`db.ts`), Markdown segmentation & spoken-text
  rules (`text.ts`), player + engines (`player.svelte.ts`, `engines.ts`,
  `phonon.ts`), PDF parsing (`liteparse.ts` worker host, `liteparseCore.ts`,
  `liteparseModels.ts`, `liteparse.worker.ts`), server client (`server.ts`)
- `src/components/` — Reader, PlayerBar, Playlist/Add/Settings/Search sheets
- `server/` — FastAPI companion (fetch, transcripts, batch TTS)

### Updating LiteParse (`@llamaindex/liteparse-wasm`)

This package is pinned to an exact version (no `^`) on purpose: each
LiteParse release expects one specific OCRia-nano model package, and this
app downloads that package itself (`src/lib/liteparseModels.ts` — sequential
streaming fetch with progress, stall timeout, and Cache API storage,
replacing upstream's black-box `OcriaNano.fromUrl()`). The model pins there
(base URL, file names, sizes, sha256 for the Latin recognizer + LayoutNet
subset) must match what the pinned WASM build expects.

When bumping the package, in the same change:

1. Check upstream's model pins for the new version
   (`crates/liteparse/src/ocr/ocria/package.rs` in `run-llama/liteparse` at
   the corresponding tag: `OCRIA_NANO_VERSION`, `MODEL_BASE_URL`, and
   `OCRIA_NANO_FILES`). A LiteParse minor release can bump the model
   version, and old model files may be rejected by the new WASM build.
2. Update `OCRIA_MODEL_BASE_URL` and `OCRIA_MODEL_FILES` in
   `src/lib/liteparseModels.ts` accordingly, and bump its Cache API name if
   the model files changed.
3. Confirm the `OcriaNano.load` argument shape in the installed
   `liteparse_wasm.d.ts` still matches (`bun run check` catches type-level
   changes, but not model-byte changes).
4. Test with `bun run check`, `bun run test`, `bun run build`, and a real
   browser upload of a scanned PDF/image (forces the OCR download + load)
   and ideally a complex multi-column/table document. A text-layer PDF
   alone does not exercise the models — if the pins were missed, text PDFs
   keep working while scanned documents fail, so the scanned upload is the
   important test.

## Privacy

Everything library-related is stored only in your browser's IndexedDB.
On-device engines (device voice, Phonon, LiteParse) send nothing anywhere.
The optional server only sees URLs you ask it to fetch and text you ask it
to synthesize — plus, only when server PDF parsing is enabled in Settings,
the PDF/image files you add.
