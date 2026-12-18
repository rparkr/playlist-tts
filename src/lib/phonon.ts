/**
 * Lazy phonon-tts WASM adapter.
 *
 * The model runs in the library's own Web Worker. On GitHub Pages the page
 * is not cross-origin isolated (no COOP/COEP headers possible), so the
 * library falls back to a single CPU thread; that is accepted for v1.
 */
import type { PhononTTS } from 'phonon-tts';

export type PhononLoadProgress = { file: string; loaded: number; total: number; cached: boolean };

let instance: PhononTTS | null = null;
let loading: Promise<PhononTTS> | null = null;

export async function loadPhonon(
  lang: string,
  onProgress?: (p: PhononLoadProgress) => void,
): Promise<PhononTTS> {
  if (instance) return instance;
  loading ??= (async () => {
    const { PhononTTS } = await import('phonon-tts');
    const tts = await PhononTTS.load({
      lang: lang as never,
      onProgress: (p) => onProgress?.(p as PhononLoadProgress),
    });
    instance = tts;
    return tts;
  })();
  try {
    return await loading;
  } catch (e) {
    loading = null;
    throw e;
  }
}

export function phononLoaded(): boolean {
  return instance !== null;
}

/** Synthesize one segment to mono PCM, honouring cancellation. */
export async function synthSegmentPcm(
  text: string,
  opts: { voice?: string; signal?: AbortSignal },
): Promise<Float32Array> {
  const tts = await loadPhonon('en');
  const chunks: Float32Array[] = [];
  const stream = tts.stream(text, { voice: opts.voice || undefined, signal: opts.signal });
  for await (const pcm of stream) chunks.push(pcm);
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
