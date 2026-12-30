# Playlist TTS companion server

Optional FastAPI server for the Playlist TTS PWA. It exists to:

- fetch web pages server-side (browser fetches hit CORS),
- extract article Markdown with `readability-lxml` + `markdownify`
  (`POST /fetch` accepts `{"articleFocus": false}` to convert the full page
  HTML instead, if readability removes too much of an article; the response's
  `articleFocusApplied` reports the mode actually used),
- proxy remote PDFs to the client (which parses them with LiteParse WASM),
- parse PDFs/images server-side with native LiteParse (`POST /parse-pdf`:
  raw bytes, or `{"url": ...}` to fetch first) when the app's server PDF
  parsing toggle is on — the native build OCRs with all cores, far faster
  than the single-threaded WASM build on scanned documents. Progress
  (per-page on OCR documents, with ETA) streams back as NDJSON lines,
- return YouTube transcripts via `youtube-transcript-api`,
- batch-generate speech audio with `ptts` (WebM/Opus via PyAV's bundled
  ffmpeg, WAV otherwise) plus a per-segment timing manifest.

The PWA works fully without it; point Settings → Server URL at this server
to enable URL ingestion and server batch TTS.

## Run locally

```bash
uv sync                  # core dependencies
uv run uvicorn app.main:app --port 8000
```

With batch TTS:

```bash
uv sync --extra batch
uv run uvicorn app.main:app --port 8000
```

With server-side PDF parsing (LiteParse; add `pdf` too for both):

```bash
uv sync --extra pdf
uv run uvicorn app.main:app --port 8000
```

The first parse request downloads the OCRia-nano models (~60 MB) and caches
them (override with `LITEPARSE_MODEL_DIR`); expect that request to be slow.

The first batch request downloads the default Phonon model (~tens of MB)
and caches it.

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `PLAYLIST_TTS_TOKEN` | _(unset)_ | If set, requests (except `/health`) need header `X-PTTS-Token: <value>`. Set this if you host the server anywhere public. |
| `PLAYLIST_TTS_CORS_ORIGINS` | `*` | Comma-separated allowed origins. Prefer pinning to your GitHub Pages origin, e.g. `https://<you>.github.io`. |
| `PLAYLIST_TTS_ALLOW_PRIVATE_URLS` | _(unset)_ | Set to `1` only for local development to allow fetching `localhost`/LAN URLs. SSRF protection blocks private addresses otherwise. |

## Deploy (Google Cloud Run)

```bash
gcloud run deploy playlist-tts-server --source . \
  --region us-central1 --allow-unauthenticated \
  --set-env-vars PLAYLIST_TTS_TOKEN=<choose-a-secret>,PLAYLIST_TTS_CORS_ORIGINS=https://<you>.github.io
```

The included `Dockerfile` installs the `batch` extra (PyAV bundles ffmpeg,
so no system packages are needed) and listens on `$PORT` (Cloud Run sets
it; locally defaults to 8000).
First-use model download happens on the first batch request — expect that
request to be slow, or warm the cache with a tiny batch call after deploy.

## Security notes

This server fetches arbitrary URLs and synthesizes arbitrary text. If it is
reachable from the internet without `PLAYLIST_TTS_TOKEN`, anyone can use it as a
fetch proxy / TTS generator on your bill. Size caps, timeouts, and
private-IP blocking limit SSRF, but they are not a substitute for the token.

## Tests

```bash
uv run pytest
uv run ruff check .
```
