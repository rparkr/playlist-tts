/**
 * LiteParse worker entry. Runs the whole parse (WASM init, OCR model
 * download/load, batch parsing) off the main thread so the UI stays
 * responsive during multi-minute parses, streaming structured progress
 * back to `liteparse.ts` which formats it for display.
 *
 * Protocol:
 *   in:  { id, bytes: ArrayBuffer }
 *   out: { id, type: 'progress', progress }
 *        { id, type: 'done', text }
 *        { id, type: 'error', message }
 */
import { parseDocument, type LiteParseProgress } from './liteparseCore';

interface ParseRequest {
  id: number;
  bytes: ArrayBuffer;
}

type WorkerOut =
  | { id: number; type: 'progress'; progress: LiteParseProgress }
  | { id: number; type: 'done'; text: string }
  | { id: number; type: 'error'; message: string };

interface WorkerContext {
  onmessage: ((event: MessageEvent<ParseRequest>) => void) | null;
  postMessage(message: WorkerOut): void;
}

const ctx = self as unknown as WorkerContext;

/** Serialise requests: one parse at a time per worker. */
let queue: Promise<void> = Promise.resolve();

ctx.onmessage = (event) => {
  const { id, bytes } = event.data;
  queue = queue.then(async () => {
    try {
      const text = await parseDocument(new Uint8Array(bytes), (progress) => {
        ctx.postMessage({ id, type: 'progress', progress });
      });
      ctx.postMessage({ id, type: 'done', text });
    } catch (e) {
      ctx.postMessage({
        id,
        type: 'error',
        message: e instanceof Error ? e.message : String(e),
      });
    }
  });
};
