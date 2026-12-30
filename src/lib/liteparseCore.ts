/**
 * Shared LiteParse parsing core, runnable in a Web Worker (normal path, see
 * `liteparse.ts`) or on the main thread (fallback). Everything here can
 * block for a long time — WASM init, model load, and especially batch
 * parsing — which is exactly why the normal path runs it in a worker and
 * reports structured progress along the way.
 *
 * Strategy:
 * 1. `isComplex` cheaply decides whether any page actually needs OCR.
 *    Born-digital PDFs (most book/article PDFs) skip the ~34 MB OCR model
 *    download entirely and parse from their text layer in well under a
 *    second per few dozen pages.
 * 2. Only documents with scanned/sparse pages download OCRia models
 *    (streaming progress via `liteparseModels`).
 * 3. Parsing runs through `openBatchSession` (bounded memory, and a
 *    progress event per batch) instead of one whole-document `parse()`,
 *    which blocks its thread until the entire document is done. The
 *    text-layer path batches 25 pages per event; the OCR path batches one
 *    page at a time (OCR takes seconds per page, so the extra batch
 *    overhead is negligible) for per-page progress and a usable ETA.
 */
import { downloadOcriaModels, type ModelDownloadProgress } from './liteparseModels';
import type { LiteParse as LiteParseInstance } from '@llamaindex/liteparse-wasm';

export type LiteParseProgress =
  | { phase: 'loading-parser' }
  | { phase: 'checking-document' }
  | { phase: 'downloading-models'; download: ModelDownloadProgress }
  | { phase: 'preparing-models' }
  | {
      phase: 'parsing';
      startPage: number;
      endPage: number;
      totalPages: number;
      /** Estimated milliseconds until the last page, once enough pages have been timed. */
      etaMs?: number;
    };

type OnProgress = (p: LiteParseProgress) => void;

function mb(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function formatRemaining(etaMs: number): string {
  const s = Math.max(0, Math.round(etaMs / 1000));
  const m = Math.floor(s / 60);
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return m > 0 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

/** Format a structured LiteParse progress event as a one-line status. */
export function formatLiteParseProgress(p: LiteParseProgress): string {
  switch (p.phase) {
    case 'loading-parser':
      return 'Loading PDF parser…';
    case 'checking-document':
      return 'Checking document…';
    case 'downloading-models': {
      const d = p.download;
      const pct = d.totalBytes > 0 ? Math.round((d.totalLoaded / d.totalBytes) * 100) : 0;
      if (pct >= 100) return 'OCR models downloaded.';
      const verb = d.cached ? 'Loading OCR models from cache' : 'Downloading OCR models (first use only)';
      return `${verb}: ${mb(d.totalLoaded)} / ${mb(d.totalBytes)} (${pct}%) — ${d.file}`;
    }
    case 'preparing-models':
      return 'Preparing OCR models…';
    case 'parsing': {
      const where = p.startPage === p.endPage
        ? `page ${p.startPage} of ${p.totalPages}`
        : `pages ${p.startPage}–${p.endPage} of ${p.totalPages}`;
      const base = p.totalPages > 0 ? `Parsing document — ${where}…` : 'Parsing document…';
      return p.etaMs !== undefined && p.etaMs > 0 ? `${base} (~${formatRemaining(p.etaMs)} left)` : base;
    }
  }
}

/** Pages parsed per batch on the fast text-layer path: bounds WASM heap use. */
const TEXT_BATCH_PAGES = 25;
/** Pages parsed per batch on the OCR path: one page per progress event. */
const OCR_BATCH_PAGES = 1;
/** Pages completed before an ETA is shown, and the recent window it is timed over. */
const MIN_ETA_PAGES = 5;
const ETA_WINDOW_PAGES = 20;

type LiteParseModule = typeof import('@llamaindex/liteparse-wasm');

type OcriaNanoInstance = ReturnType<LiteParseModule['OcriaNano']['load']>;

let modulePromise: Promise<LiteParseModule> | null = null;
let ocriaPromise: Promise<OcriaNanoInstance> | null = null;

/** Load + initialise the WASM module once per realm (worker or page). */
async function loadModule(onProgress?: OnProgress): Promise<LiteParseModule> {
  modulePromise ??= (async () => {
    const [mod, { default: wasmUrl }] = await Promise.all([
      import('@llamaindex/liteparse-wasm'),
      import('@llamaindex/liteparse-wasm/liteparse_wasm_bg.wasm?url'),
    ]);
    onProgress?.({ phase: 'loading-parser' });
    await mod.default(wasmUrl);
    return mod;
  })();
  try {
    return await modulePromise;
  } catch (e) {
    modulePromise = null;
    throw e;
  }
}

/** Download + prepare the OCR models once per realm; later calls reuse them. */
async function loadOcria(mod: LiteParseModule, onProgress?: OnProgress) {
  ocriaPromise ??= (async () => {
    const files = await downloadOcriaModels((download) => {
      onProgress?.({ phase: 'downloading-models', download });
    });
    onProgress?.({ phase: 'preparing-models' });
    const need = (name: string): Uint8Array => {
      const bytes = files.get(name);
      if (!bytes) throw new Error(`OCR model file missing after download: ${name}`);
      return bytes;
    };
    return mod.OcriaNano.load({
      det: need('det.onnx'),
      detMeta: need('det.meta.json'),
      router: need('router.onnx'),
      recLatin: {
        onnx: need('rec_latin.onnx'),
        charset: need('rec_latin.charset.json'),
        meta: need('rec_latin.meta.json'),
      },
      tablenet: need('tablenet.onnx'),
      tablenetAxial: need('tablenet_axial.bin'),
    });
  })();
  try {
    return await ocriaPromise;
  } catch (e) {
    ocriaPromise = null;
    throw e;
  }
}

/**
 * Parse in page batches, emitting one progress event per completed batch.
 * The ETA times a recent window of pages (not the whole run) so it tracks
 * documents whose per-page cost changes partway through — e.g. fast
 * text-layer pages followed by slow scanned ones in a hybrid PDF.
 */
async function parseInBatches(
  parser: LiteParseInstance,
  bytes: Uint8Array,
  onProgress?: OnProgress,
  batchPages: number = TEXT_BATCH_PAGES,
): Promise<string> {
  const session = await parser.openBatchSession(bytes, batchPages);
  try {
    const startedAt = Date.now();
    const samples = [{ atMs: startedAt, completedPages: 0 }];
    const parts: string[] = [];
    let batch: Awaited<ReturnType<typeof session.nextBatch>>;
    while ((batch = await session.nextBatch()) !== undefined) {
      parts.push(batch.result.text);
      const now = Date.now();
      const completedPages = batch.endPage;
      samples.push({ atMs: now, completedPages });
      let baseIndex = samples.length - 1;
      while (baseIndex > 0) {
        const prevDiff = completedPages - samples[baseIndex - 1].completedPages;
        // Always step back at least one sample (a 25-page text batch is already
        // wider than the window); after that, stop once outside the window.
        if (prevDiff > ETA_WINDOW_PAGES && baseIndex < samples.length - 1) break;
        baseIndex -= 1;
      }
      const base = samples[baseIndex];
      const timedPages = completedPages - base.completedPages;
      const timedMs = now - base.atMs;
      const remainingPages = session.totalPages - completedPages;
      const etaMs = timedPages >= MIN_ETA_PAGES && timedMs > 0 && remainingPages > 0
        ? (timedMs * remainingPages) / timedPages
        : undefined;
      onProgress?.({
        phase: 'parsing',
        startPage: batch.startPage,
        endPage: batch.endPage,
        totalPages: session.totalPages,
        etaMs,
      });
    }
    return parts.join('\n\n');
  } finally {
    try { session.free(); } catch { /* already released */ }
  }
}

/**
 * Parse a PDF (or image) to Markdown text. Throws with a user-readable
 * message on failure (stalled download, corrupt file, no extractable text).
 */
export async function parseDocument(
  bytes: Uint8Array,
  onProgress?: OnProgress,
): Promise<string> {
  const mod = await loadModule(onProgress);
  const plain = new mod.LiteParse({
    ocrEnabled: false,
    outputFormat: 'markdown',
    keepHeadersFooters: false,
  });

  onProgress?.({ phase: 'checking-document' });
  let needsOcr = true;
  try {
    const pages = await plain.isComplex(bytes);
    needsOcr = pages.some((p) => p.needsOcr);
  } catch {
    // Complexity check is only an optimisation gate; if it fails, fall back
    // to the full OCR path rather than failing the document outright.
    needsOcr = true;
  }

  if (!needsOcr) {
    const text = await parseInBatches(plain, bytes, onProgress);
    if (text.trim()) return text.trim();
    // Text layer came back empty despite the check — try the OCR path.
  }

  const ocria = await loadOcria(mod, onProgress);
  const parser = mod.LiteParse.withOcriaNano(
    { ocrEnabled: true, outputFormat: 'markdown', keepHeadersFooters: false },
    ocria,
  );
  const text = await parseInBatches(parser, bytes, onProgress, OCR_BATCH_PAGES);
  const trimmed = text.trim();
  if (!trimmed) throw new Error('No text could be extracted from this document.');
  return trimmed;
}
