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

export function phononVoices(): string[] {
  return instance?.voices ?? [];
}

export interface ClientBatchResult {
  blob: Blob;
  format: string;
  /** Per-segment durations in seconds, in segment order. */
  durationsSec: number[];
}

/**
 * Pre-generate a whole item client-side: synthesize every segment, concat
 * the PCM, and encode one WAV. (Server batch produces WebM/Opus when ffmpeg
 * is present; WAV is the dependency-free client fallback and still stores
 * fine in IndexedDB.)
 */
export async function generateBatchClient(
  texts: string[],
  opts: {
    voice?: string;
    lang: string;
    signal?: AbortSignal;
    onProgress?: (done: number, total: number) => void;
  },
): Promise<ClientBatchResult> {
  const tts = await loadPhonon(opts.lang);
  const { encodeWav } = await import('phonon-tts');
  const parts: Float32Array[] = [];
  const durationsSec: number[] = [];
  for (let i = 0; i < texts.length; i++) {
    if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const pcm = await synthSegmentPcm(texts[i], { voice: opts.voice, lang: opts.lang, signal: opts.signal });
    parts.push(pcm);
    durationsSec.push(pcm.length / tts.sampleRate);
    opts.onProgress?.(i + 1, texts.length);
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const all = new Float32Array(total);
  let off = 0;
  for (const p of parts) { all.set(p, off); off += p.length; }
  return { blob: encodeWav(all, tts.sampleRate), format: 'wav', durationsSec };
}

/** Synthesize one segment to mono PCM, honouring cancellation. */
export async function synthSegmentPcm(
  text: string,
  opts: { voice?: string; lang?: string; signal?: AbortSignal },
): Promise<Float32Array> {
  const tts = await loadPhonon(opts.lang ?? 'en');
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
