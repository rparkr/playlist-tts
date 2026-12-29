/**
 * PDF/image → Markdown via LiteParse WASM, run in a Web Worker.
 *
 * The worker keeps model downloads, OCR model preparation, and parsing off
 * the main thread — on a phone those steps can take minutes for a large
 * document, and on the main thread they freeze the UI completely behind
 * whatever message was last painted. The worker streams structured
 * progress (per-file download MB/%, per-batch page ranges) which is
 * formatted here for the busy indicator. If workers are unavailable, falls
 * back to the same core on the main thread.
 */
import { formatLiteParseProgress, parseDocument, type LiteParseProgress } from './liteparseCore';
import LiteParseWorker from './liteparse.worker.ts?worker';

interface WorkerReplyProgress { id: number; type: 'progress'; progress: LiteParseProgress }
interface WorkerReplyDone { id: number; type: 'done'; text: string }
interface WorkerReplyError { id: number; type: 'error'; message: string }
type WorkerReply = WorkerReplyProgress | WorkerReplyDone | WorkerReplyError;

/** Sentinel: the worker itself failed before doing any work — retry locally. */
class WorkerUnavailableError extends Error {}

interface PendingRequest {
  resolve: (text: string) => void;
  reject: (e: Error) => void;
  onProgress?: (msg: string) => void;
  sawProgress: boolean;
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, PendingRequest>();

function failAllPending(e: Error): void {
  for (const [id, req] of pending) {
    pending.delete(id);
    req.reject(req.sawProgress ? e : new WorkerUnavailableError(e.message));
  }
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const w = new LiteParseWorker();
  w.onmessage = (event: MessageEvent<WorkerReply>) => {
    const data = event.data;
    const req = pending.get(data.id);
    if (!req) return;
    if (data.type === 'progress') {
      req.sawProgress = true;
      req.onProgress?.(formatLiteParseProgress(data.progress));
    } else if (data.type === 'done') {
      pending.delete(data.id);
      req.resolve(data.text);
    } else {
      pending.delete(data.id);
      req.reject(new Error(data.message));
    }
  };
  w.onerror = (event: ErrorEvent) => {
    const message = event.message || 'LiteParse worker failed to start.';
    failAllPending(new Error(message));
    w.terminate();
    if (worker === w) worker = null;
  };
  worker = w;
  return w;
}

function parseInWorker(
  bytes: Uint8Array,
  onProgress?: (msg: string) => void,
): Promise<string> {
  const w = ensureWorker();
  const id = nextId++;
  // Transfer an owned copy so the caller's buffer stays valid.
  const copy = bytes.slice();
  return new Promise<string>((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress, sawProgress: false });
    w.postMessage({ id, bytes: copy.buffer }, [copy.buffer as ArrayBuffer]);
  });
}

/**
 * Parse PDF/image bytes to Markdown. `onProgress` receives one-line status
 * updates, including byte-level OCR model download progress on first use.
 */
export async function parsePdfToMarkdown(
  bytes: Uint8Array,
  onProgress?: (msg: string) => void,
): Promise<string> {
  if (typeof Worker === 'undefined') {
    return parseDocument(bytes, (p) => onProgress?.(formatLiteParseProgress(p)));
  }
  try {
    return await parseInWorker(bytes, onProgress);
  } catch (e) {
    if (e instanceof WorkerUnavailableError) {
      return parseDocument(bytes, (p) => onProgress?.(formatLiteParseProgress(p)));
    }
    throw e;
  }
}
