/**
 * Low-level TTS primitives shared by the player.
 *
 * SpeechSynthesis is wrapped in an abortable promise; Phonon PCM is played
 * through WebAudio BufferSources. The player (player.svelte.ts) owns queue
 * policy, prefetching, and playlist advancement.
 */
import { loadPhonon, synthSegmentPcm } from './phonon';
import type { SegmentAudioRef } from './types';

// --- SpeechSynthesis ---------------------------------------------------------

let speechVoicesCache: SpeechSynthesisVoice[] = [];

export function speechVoices(): SpeechSynthesisVoice[] {
  if (typeof speechSynthesis === 'undefined') return [];
  const voices = speechSynthesis.getVoices();
  if (voices.length) {
    // Some Android engines report the same voiceURI more than once. The
    // Settings voice list is keyed by voiceURI, and Svelte throws
    // `each_key_duplicate` mid-flush on duplicate keys — leaving the sheet
    // (and the button that opens it) unresponsive until reload. Keep the
    // first entry per URI; `speakSpeech` already resolves voices by first
    // match, so deduplication doesn't change which voice speaks.
    const seen = new Set<string>();
    speechVoicesCache = voices.filter((v) => {
      if (seen.has(v.voiceURI)) return false;
      seen.add(v.voiceURI);
      return true;
    });
  }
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

/**
 * Speak one segment; resolves on natural end, rejects AbortError if cancelled.
 *
 * `onStart` fires when the utterance actually begins sounding (not when it
 * is handed to the synthesizer), so callers can start progress clocks then
 * instead of counting synthesis latency as heard audio.
 */
export function speakSpeech(
  text: string,
  opts: { voiceURI?: string; rate: number; signal?: AbortSignal; onStart?: () => void },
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
    u.onstart = () => { if (!settled) opts.onStart?.(); };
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

/**
 * Pitch-preserving time-stretch by WSOLA (waveform similarity overlap-add).
 *
 * `AudioBufferSourceNode.playbackRate` resamples, which shifts pitch along
 * with tempo (the chipmunk effect). WSOLA instead repeats or drops short
 * windowed grains — chosen to line up with the waveform already synthesized,
 * so pitch periods survive intact — giving faster/slower speech at the same
 * pitch. `rate > 1` shortens, `rate < 1` lengthens. Returns the input
 * unchanged at (near) unity rate or for very short clips.
 */
export function timeStretchPcm(input: Float32Array, rate: number): Float32Array {
  if (!Number.isFinite(rate) || rate <= 0 || Math.abs(rate - 1) < 0.01 || input.length < 4096) {
    return input;
  }
  const win = 1024;
  const synHop = 256;
  const anaHop = synHop * rate;
  const corrLen = 256;
  const search = 192;
  const hann = new Float32Array(win);
  for (let i = 0; i < win; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (win - 1));

  const outLen = Math.ceil(input.length / rate) + win;
  const out = new Float32Array(outLen);
  const sum = new Float32Array(outLen);
  const addFrame = (anaPos: number, synPos: number) => {
    for (let i = 0; i < win; i++) {
      const a = anaPos + i;
      if (a < 0 || a >= input.length) continue;
      out[synPos + i] += input[a] * hann[i];
      sum[synPos + i] += hann[i];
    }
  };

  addFrame(0, 0);
  let anaPos = anaHop;
  let synPos = synHop;
  while (Math.round(anaPos) + win <= input.length && synPos + win < outLen) {
    const expected = Math.round(anaPos);
    // Reference tail: the already-synthesized (window-normalized) waveform.
    let bestDelta = 0;
    let bestScore = -Infinity;
    const score = (delta: number): number => {
      let s = 0;
      for (let i = 0; i < corrLen; i++) {
        const o = synPos + i;
        const a = expected + delta + i;
        if (a < 0 || a >= input.length || sum[o] < 1e-3) continue;
        s += (out[o] / sum[o]) * input[a];
      }
      return s;
    };
    for (let d = -search; d <= search; d += 4) {
      const s = score(d);
      if (s > bestScore) { bestScore = s; bestDelta = d; }
    }
    for (let d = Math.max(-search, bestDelta - 4); d <= Math.min(search, bestDelta + 4); d++) {
      const s = score(d);
      if (s > bestScore) { bestScore = s; bestDelta = d; }
    }
    addFrame(expected + bestDelta, synPos);
    anaPos += anaHop;
    synPos += synHop;
  }
  for (let i = 0; i < outLen; i++) {
    if (sum[i] > 1e-3) out[i] /= sum[i];
  }
  return out.slice(0, Math.round(input.length / rate));
}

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
  /** Seconds of audio at the chosen rate (after pitch-preserving stretch). */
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
  const clamped = Math.min(3, Math.max(0.5, rate));
  // Time-stretch instead of resampling so the voice's pitch stays constant
  // at any rate (playbackRate alone would raise/lower the pitch with tempo).
  let playBuf = buffer;
  if (buffer.numberOfChannels === 1 && Math.abs(clamped - 1) >= 0.01) {
    const pcm = buffer.getChannelData(0);
    const stretched = timeStretchPcm(pcm, clamped);
    if (stretched !== pcm) {
      playBuf = ctx.createBuffer(1, stretched.length, buffer.sampleRate);
      playBuf.getChannelData(0).set(stretched);
    }
  }
  const source = ctx.createBufferSource();
  source.buffer = playBuf;
  source.playbackRate.value = 1;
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
  return { durationSec: playBuf.duration, finished, stop };
}

// --- Phonon synthesis (prefetch-friendly) ------------------------------------

export async function synthPhononSegment(
  text: string,
  opts: { voice?: string; lang: string; signal?: AbortSignal; rtfKey?: string; cacheRef?: SegmentAudioRef },
): Promise<Float32Array> {
  await loadPhonon(opts.lang);
  return synthSegmentPcm(text, { voice: opts.voice, lang: opts.lang, signal: opts.signal, rtfKey: opts.rtfKey, cacheRef: opts.cacheRef });
}
