/**
 * OCRia-nano-1.5 model downloads (Latin recognizer + LayoutNet only).
 *
 * This replaces the upstream `OcriaNano.fromUrl()` black box, which fetches
 * every file in parallel with no progress reporting and no timeout: on a
 * flaky mobile connection one stalled request hangs the whole parse forever
 * behind a static "Downloading OCR models…" message. Here each file is
 * fetched sequentially with a streaming reader, so callers get byte-level
 * progress per file and an idle-stall abort (no bytes for the idle
 * timeout) turns a silent hang into a clear, retryable error.
 * Downloaded files are size/sha256-checked against the upstream v1.5.2 pins
 * and kept in the Cache API (one file at a time, so a failed attempt resumes
 * with only the missing files).
 *
 * Keep the pins below in lockstep with the exactly-pinned
 * `@llamaindex/liteparse-wasm` version — see "Updating LiteParse" in the
 * README before bumping that package.
 */

/** One pinned model file from the OCRia-nano v1.5.2 release. */
export interface OcriaModelFile {
  name: string;
  size: number;
  sha256: string;
}

export const OCRIA_MODEL_BASE_URL = 'https://huggingface.co/llamaindex/OCRia-nano/resolve/v1.5.2';

/** Latin recognizer + LayoutNet — the same subset `fromUrl({scripts:['latin'], layout:true})` fetches. */
export const OCRIA_MODEL_FILES: readonly OcriaModelFile[] = [
  { name: 'det.onnx', size: 1_841_589, sha256: 'd25798f552d3a8f593d569ebfe4abc0b51b4f546e77dc310dbe49148b1efc3a0' },
  { name: 'det.meta.json', size: 17, sha256: 'ada6b3c5de0800eb43fa81dbec714d47cd2a712a22952ef23cf38c805b27350e' },
  { name: 'router.onnx', size: 159_029, sha256: 'daccb2e3ce3891b7cb95037ada3861e05fd288d7678d2a1e662d9483e04dd361' },
  { name: 'rec_latin.onnx', size: 4_908_333, sha256: '98c4d195af6f9926c96ee0d7c87f5d0dea77f9b868ffb5cba79a616fc5483cc8' },
  { name: 'rec_latin.charset.json', size: 5_106, sha256: '28750343723775058ac5f5455bca5d23bd31a9f93d887ae70260e3ac029988d0' },
  { name: 'rec_latin.meta.json', size: 36, sha256: '955ab1af09fed77c7da9449693e4a1aab79ca50c9fb258a4c431e9acec0e21dd' },
  { name: 'tablenet.onnx', size: 25_321_249, sha256: 'fbf0f88fb977ad42fb9fdcb6610ba3e3fea6f44e0d157faa3c3d6bc46597d1f3' },
  { name: 'tablenet_axial.bin', size: 1_731_713, sha256: '92176b8f924d10f58ff26432d85e756adfb294bd8f073a118a3ed9e198197b7d' },
];

export const OCRIA_MODELS_TOTAL_BYTES = OCRIA_MODEL_FILES.reduce((n, f) => n + f.size, 0);

/** Cache API cache holding the downloaded OCR model files (measured/cleared by `storage.ts`). */
export const OCR_CACHE_NAME = 'liteparse-ocria-models-v1';
const DEFAULT_IDLE_TIMEOUT_MS = 20_000;
const PROGRESS_INTERVAL_MS = 200;

export interface ModelDownloadProgress {
  /** File currently being fetched (or just served from cache). */
  file: string;
  /** Bytes received for `file` so far (== its full size once cached/complete). */
  fileLoaded: number;
  /** Expected size of `file`. */
  fileTotal: number;
  /** Bytes received across all files, including completed ones. */
  totalLoaded: number;
  totalBytes: number;
  cached: boolean;
}

export interface DownloadModelsOptions {
  files?: readonly OcriaModelFile[];
  baseUrl?: string;
  idleTimeoutMs?: number;
}

function mb(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function stallMessage(file: OcriaModelFile, received: number, idleMs: number): string {
  const secs = Math.round(idleMs / 1000);
  const detail = received > 0
    ? `received ${mb(received)} of ${mb(file.size)} and no data arrived for ${secs} s`
    : `no data arrived for ${secs} s`;
  return (
    `Downloading OCR model ${file.name} stalled: ${detail}. ` +
    'Check your connection (Wi-Fi may help) and try again — files already downloaded are kept.'
  );
}

async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest('SHA-256', bytes.slice().buffer as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifyFile(file: OcriaModelFile, bytes: Uint8Array): Promise<void> {
  if (bytes.length !== file.size) {
    throw new Error(`Downloaded OCR model ${file.name} has ${bytes.length} bytes, expected ${file.size}. Please try again.`);
  }
  const got = await sha256Hex(bytes);
  if (got !== null && got !== file.sha256) {
    throw new Error(`Downloaded OCR model ${file.name} failed its integrity check. Please try again.`);
  }
}

/** Fetch one file with streaming progress and an idle-stall abort. */
async function fetchFileStreaming(
  url: string,
  file: OcriaModelFile,
  idleTimeoutMs: number,
  onChunk: (loaded: number) => void,
): Promise<Uint8Array> {
  const controller = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleTimeoutMs);
  };
  armIdleTimer();
  try {
    let res: Response;
    try {
      res = await fetch(url, { signal: controller.signal });
    } catch (e) {
      if (timedOut) throw new Error(stallMessage(file, 0, idleTimeoutMs));
      throw e;
    }
    if (!res.ok) throw new Error(`Downloading OCR model ${file.name} failed: HTTP ${res.status}.`);
    const reader = res.body?.getReader();
    if (!reader) {
      // No streaming body (very old browser): one shot, still stall-guarded
      // only until headers arrive — acceptable fallback.
      const bytes = new Uint8Array(await res.arrayBuffer());
      onChunk(bytes.length);
      return bytes;
    }
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    for (;;) {
      armIdleTimer();
      let part: ReadableStreamReadResult<Uint8Array>;
      try {
        part = await reader.read();
      } catch (e) {
        if (timedOut) throw new Error(stallMessage(file, loaded, idleTimeoutMs));
        throw e;
      }
      if (part.done) break;
      chunks.push(part.value);
      loaded += part.value.length;
      onChunk(Math.min(loaded, file.size));
    }
    const out = new Uint8Array(loaded);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  } finally {
    clearTimeout(idleTimer);
  }
}

/**
 * Download (or serve from the Cache API) every model file, reporting
 * byte-level progress. Returns the raw file bytes keyed by file name for
 * `OcriaNano.load`.
 */
export async function downloadOcriaModels(
  onProgress?: (p: ModelDownloadProgress) => void,
  opts: DownloadModelsOptions = {},
): Promise<Map<string, Uint8Array>> {
  const files = opts.files ?? OCRIA_MODEL_FILES;
  const baseUrl = (opts.baseUrl ?? OCRIA_MODEL_BASE_URL).replace(/\/+$/, '');
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const totalBytes = files.reduce((n, f) => n + f.size, 0);
  const result = new Map<string, Uint8Array>();
  let cache: Cache | undefined;
  try {
    cache = typeof caches !== 'undefined' ? await caches.open(OCR_CACHE_NAME) : undefined;
  } catch { cache = undefined; }

  let completedBytes = 0;
  for (const file of files) {
    const url = `${baseUrl}/${file.name}`;
    const emit = (fileLoaded: number, cached: boolean) => {
      onProgress?.({
        file: file.name,
        fileLoaded,
        fileTotal: file.size,
        totalLoaded: completedBytes + fileLoaded,
        totalBytes,
        cached,
      });
    };
    let bytes: Uint8Array | undefined;
    if (cache) {
      const hit = await cache.match(url).catch(() => undefined);
      if (hit) {
        const hitBytes = new Uint8Array(await hit.arrayBuffer());
        if (hitBytes.length === file.size) {
          bytes = hitBytes;
          emit(file.size, true);
        }
      }
    }
    if (!bytes) {
      let lastEmit = 0;
      bytes = await fetchFileStreaming(url, file, idleTimeoutMs, (loaded) => {
        const now = Date.now();
        if (loaded >= file.size || now - lastEmit >= PROGRESS_INTERVAL_MS) {
          lastEmit = now;
          emit(loaded, false);
        }
      });
      await verifyFile(file, bytes);
      emit(file.size, false);
      if (cache) {
        await cache.put(url, new Response(bytes.slice().buffer as ArrayBuffer)).catch(() => undefined);
      }
    }
    result.set(file.name, bytes);
    completedBytes += file.size;
  }
  return result;
}
