# Playlist TTS companion server

Optional FastAPI server for the Playlist TTS PWA. It exists to:

- fetch web pages server-side (browser fetches hit CORS),
- extract article Markdown with `readability-lxml` + `markdownify`
  (`POST /fetch` accepts `{"articleFocus": false}` for a guarded light
  cleanup instead — scripts/styles, navigation, ads, footers, and other
  obvious chrome are pruned without readability selecting a single article
  candidate, so content readability might remove is kept; or
  `{"mode": "full"}` for the raw full page. The response's `articleMode`
  (`focused`/`light`/`full`) and `articleFocusApplied` report the mode
  actually used, including fallbacks when an extraction yields no Markdown),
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

The included `Dockerfile` installs the `batch` and `pdf` extras (PyAV
bundles ffmpeg, so no system packages are needed) and listens on `$PORT`
(Cloud Run sets it; locally defaults to 8000). First-use model downloads
(Phonon for batch TTS, OCRia-nano for `/parse-pdf`) happen on the first
relevant request in each fresh instance — expect that request to be slow.

Pushes to `main` that touch `server/**` automatically deploy to Cloud Run
via [`.github/workflows/deploy-server.yml`](../.github/workflows/deploy-server.yml):
it builds `server/Dockerfile`, pushes the image to Artifact Registry tagged
with the commit SHA, updates the existing service (preserving its Secret
Manager token reference and CORS setting), and smoke-tests `/health`. A
manual first run is available via **Actions → Deploy server to Cloud Run →
Run workflow**.

### One-time setup

The workflow requires a one-time Google Cloud configuration (Workload
Identity Federation — no long-lived credentials in GitHub) and three
repository variables. It only *updates* an existing service, so do the
initial deploy (step 3) before relying on it.

1. **Google Cloud resources and identities** (project must have a billing
   account; `--min-instances=0` keeps idle cost at zero for the free-tier
   allotment — consider a budget alert in the console):

   ```bash
   PROJECT_ID=<your-gcp-project>
   REGION=us-central1   # adjust if you use another region everywhere below
   gcloud config set project "$PROJECT_ID"
   gcloud services enable run.googleapis.com artifactregistry.googleapis.com \
     iamcredentials.googleapis.com secretmanager.googleapis.com cloudbuild.googleapis.com

   # Image registry
   gcloud artifacts repositories create playlist-tts --repository-format=docker \
     --location="$REGION" --description="Playlist TTS server images"

   # Runtime identity the service runs as, and the API token in Secret Manager
   # (never in GitHub, and never in the public PWA bundle)
   gcloud iam service-accounts create playlist-tts-server \
     --display-name="Playlist TTS server"
   RUNTIME_SA="playlist-tts-server@${PROJECT_ID}.iam.gserviceaccount.com"
   printf %s "$PLAYLIST_TTS_TOKEN" | gcloud secrets create playlist-tts-token --data-file=-
   gcloud secrets add-iam-policy-binding playlist-tts-token \
     --member="serviceAccount:${RUNTIME_SA}" --role=roles/secretmanager.secretAccessor

   # Deployer identity GitHub Actions impersonates (via OIDC below)
   gcloud iam service-accounts create github-actions-deployer \
     --display-name="GitHub Actions Cloud Run deployer"
   DEPLOYER_SA="github-actions-deployer@${PROJECT_ID}.iam.gserviceaccount.com"
   gcloud projects add-iam-policy-binding "$PROJECT_ID" \
     --member="serviceAccount:${DEPLOYER_SA}" --role=roles/run.developer
   gcloud artifacts repositories add-iam-policy-binding playlist-tts --location="$REGION" \
     --member="serviceAccount:${DEPLOYER_SA}" --role=roles/artifactregistry.writer
   gcloud iam service-accounts add-iam-policy-binding "$RUNTIME_SA" \
     --member="serviceAccount:${DEPLOYER_SA}" --role=roles/iam.serviceAccountUser

   # Workload Identity Federation, restricted to this repository
   gcloud iam workload-identity-pools create github-actions --location=global \
     --display-name="GitHub Actions"
   gcloud iam workload-identity-pools providers create-oidc github-actions-provider \
     --location=global --workload-identity-pool=github-actions \
     --display-name="rparkr/playlist-tts" \
     --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.repository_owner=assertion.repository_owner" \
     --attribute-condition="assertion.repository=='rparkr/playlist-tts'"
   POOL_NAME=$(gcloud iam workload-identity-pools describe github-actions \
     --location=global --format='value(name)')
   gcloud iam service-accounts add-iam-policy-binding "$DEPLOYER_SA" \
     --member="principalSet://iam.googleapis.com/${POOL_NAME}/attribute.repository/rparkr/playlist-tts" \
     --role=roles/iam.workloadIdentityUser
   ```

2. **GitHub repository variables** (**Settings → Secrets and variables →
   Actions → Variables**, or `gh variable set …`):

   | Variable | Required | Value |
   |---|---|---|
   | `GCP_PROJECT_ID` | yes | your GCP project ID |
   | `WIF_PROVIDER` | yes | full provider resource name (`gcloud iam workload-identity-pools providers describe github-actions-provider --location=global --workload-identity-pool=github-actions --format='value(name)'`) |
   | `DEPLOY_SERVICE_ACCOUNT` | yes | `github-actions-deployer@<project>.iam.gserviceaccount.com` |
   | `GCP_REGION` | no | defaults to `us-central1` |
   | `CLOUD_RUN_SERVICE` | no | defaults to `playlist-tts-server` |
   | `ARTIFACT_REGISTRY_REPOSITORY` | no | defaults to `playlist-tts` |

   No GitHub secrets are needed: the API token lives only in Secret
   Manager, referenced by the service.

3. **Initial deploy** (creates the service with the token secret reference,
   CORS pinned to the hosted PWA origin, and the resource settings the
   workflow reapplies):

   ```bash
   gcloud run deploy playlist-tts-server --source server --region="$REGION" \
     --allow-unauthenticated \
     --service-account="$RUNTIME_SA" \
     --min-instances=0 --max-instances=3 --cpu=2 --memory=2Gi \
     --timeout=900 --concurrency=4 \
     --set-secrets="PLAYLIST_TTS_TOKEN=playlist-tts-token:latest" \
     --set-env-vars="PLAYLIST_TTS_CORS_ORIGINS=https://rparkr.github.io"
   ```

To rotate the token later: `gcloud secrets versions add playlist-tts-token
--data-file=-` with the new value, trigger a deploy (next server change or
manual workflow run), and update the token in the app's Settings on each
device.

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
