/**
 * Low-level TTS primitives shared by the player.
 *
 * SpeechSynthesis is wrapped in an abortable promise; Phonon PCM is played
 * through WebAudio BufferSources. The player (player.svelte.ts) owns queue
 * policy, prefetching, and playlist advancement.
 */
import { loadPhonon, synthSegmentPcm } from './phonon';

// --- SpeechSynthesis ---------------------------------------------------------

let speechVoicesCache: SpeechSynthesisVoice[] = [];

export function speechVoices(): SpeechSynthesisVoice[] {
  if (typeof speechSynthesis === 'undefined') return [];
  const voices = speechSynthesis.getVoices();
  if (voices.length) speechVoicesCache = voices;
  return speechVoicesCache;
}

export function onSpeechVoicesChanged(cb: () => void): () => void {
  if (typeof speechSynthesis === 'undefined') return () => {};
  speechSynthesis.addEventListener('voiceschanged', cb);
  return () => speechSynthesis.removeEventListener('voiceschanged', cb);
}

export function cancelSpeech(): void {
  if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
}

/** Speak one segment; resolves on natural end, rejects AbortError if cancelled. */
export function speakSpeech(
  text: string,
  opts: { voiceURI?: string; rate: number; signal?: AbortSignal },
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof speechSynthesis === 'undefined') {
      reject(new Error('SpeechSynthesis is not available in this browser.'));
      return;
    }
    if (opts.signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const u = new SpeechSynthesisUtterance(text);
    u.rate = Math.min(10, Math.max(0.1, opts.rate));
    const voices = speechVoices();
    const voice = voices.find((v) => v.voiceURI === opts.voiceURI);
    if (voice) { u.voice = voice; u.lang = voice.lang; }
    let settled = false;
    const cleanup = () => opts.signal?.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      speechSynthesis.cancel();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    u.onend = () => { if (!settled) { settled = true; cleanup(); resolve(); } };
    u.onerror = (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (e.error === 'canceled' || e.error === 'interrupted') {
        reject(new DOMException('Aborted', 'AbortError'));
      } else {
        reject(new Error(`SpeechSynthesis error: ${e.error}`));
      }
    };
    speechSynthesis.speak(u);
  });
}

// --- WebAudio (Phonon PCM) ---------------------------------------------------

let audioCtx: AudioContext | null = null;

export function getAudioContext(): AudioContext {
  audioCtx ??= new AudioContext();
  return audioCtx;
}

export function pcmToBuffer(ctx: AudioContext, pcm: Float32Array, sampleRate: number): AudioBuffer {
  const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
  buffer.getChannelData(0).set(pcm);
  return buffer;
}

export interface PlayingBuffer {
  /** Seconds of audio at the chosen rate (buffer duration / rate). */
  durationSec: number;
  /** Resolves when playback finishes naturally; rejects AbortError on stop. */
  finished: Promise<void>;
  stop: () => void;
}

export function playBuffer(
  ctx: AudioContext,
  buffer: AudioBuffer,
  rate: number,
  signal?: AbortSignal,
): PlayingBuffer {
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.value = Math.min(2, Math.max(0.5, rate));
  source.connect(ctx.destination);
  let settled = false;
  let resolveFn!: () => void;
  let rejectFn!: (e: unknown) => void;
  const finished = new Promise<void>((res, rej) => { resolveFn = res; rejectFn = rej; });
  const stop = () => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener('abort', onAbort);
    try { source.stop(); } catch { /* already stopped */ }
    rejectFn(new DOMException('Aborted', 'AbortError'));
  };
  const onAbort = () => stop();
  signal?.addEventListener('abort', onAbort, { once: true });
  source.onended = () => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener('abort', onAbort);
    resolveFn();
  };
  source.start();
  return { durationSec: buffer.duration / source.playbackRate.value, finished, stop };
}

// --- Phonon synthesis (prefetch-friendly) ------------------------------------

export async function synthPhononSegment(
  text: string,
  opts: { voice?: string; lang: string; signal?: AbortSignal },
): Promise<Float32Array> {
  await loadPhonon(opts.lang);
  return synthSegmentPcm(text, { voice: opts.voice, lang: opts.lang, signal: opts.signal });
}
