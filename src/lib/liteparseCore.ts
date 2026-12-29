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
 *    which blocks its thread until the entire document is done.
 */
import { downloadOcriaModels, type ModelDownloadProgress } from './liteparseModels';
import type { LiteParse as LiteParseInstance } from '@llamaindex/liteparse-wasm';

export type LiteParseProgress =
  | { phase: 'loading-parser' }
  | { phase: 'checking-document' }
  | { phase: 'downloading-models'; download: ModelDownloadProgress }
  | { phase: 'preparing-models' }
  | { phase: 'parsing'; startPage: number; endPage: number; totalPages: number };

type OnProgress = (p: LiteParseProgress) => void;

function mb(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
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
    case 'parsing':
      return p.totalPages > 0
        ? `Parsing document — pages ${p.startPage}–${p.endPage} of ${p.totalPages}…`
        : 'Parsing document…';
  }
}

/** Pages parsed per batch: bounds WASM heap use and gives progress updates. */
const BATCH_PAGES = 25;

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

/** Parse in page batches, emitting one progress event per completed batch. */
async function parseInBatches(
  parser: LiteParseInstance,
  bytes: Uint8Array,
  onProgress?: OnProgress,
): Promise<string> {
  const session = await parser.openBatchSession(bytes, BATCH_PAGES);
  try {
    const parts: string[] = [];
    let batch: Awaited<ReturnType<typeof session.nextBatch>>;
    while ((batch = await session.nextBatch()) !== undefined) {
      parts.push(batch.result.text);
      onProgress?.({
        phase: 'parsing',
        startPage: batch.startPage,
        endPage: batch.endPage,
        totalPages: session.totalPages,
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
  const text = await parseInBatches(parser, bytes, onProgress);
  const trimmed = text.trim();
  if (!trimmed) throw new Error('No text could be extracted from this document.');
  return trimmed;
}
