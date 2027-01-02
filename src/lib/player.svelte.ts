/**
 * Playback state machine.
 *
 * One player fronts three engines:
 *  - `speech`  SpeechSynthesis, segment by segment (default).
 *  - `phonon`  client WASM synthesis per segment, with the next segments
 *              pre-synthesized into PCM while the current one plays.
 *  - `batch`   a pregenerated audio file (server or client) played through
 *              an <audio> element, so it keeps playing with the screen
 *              locked; the timing manifest maps time → segment.
 *
 * Position (playlist/item/segment) is persisted on every change, and voice
 * + rate live in settings, so a reload restores the exact spot, paused.
 */
import { cancelSpeech, getAudioContext, pcmToBuffer, playBuffer, speakSpeech, synthPhononSegment } from './engines';
import { batchRtfStatKey, charsPerSec, estimateSeconds, statKey } from './estimates';
import {
  generateBatchClient,
} from './phonon';
import { deleteAudio, deleteSegmentAudioForItemVoice, getAudio, getItem, getPosition, listItems, listSegments, putAudio, recordRtf, recordStat, setPosition } from './db';
import { generateBatchServer } from './server';
import { settings, updateSettings } from './settings.svelte';
import type { AudioManifestEntry, AudioRecord, BatchGenerationProgress, Segment } from './types';

export type PlayerStatus = 'idle' | 'loading' | 'playing' | 'paused';

const PLAYER_KEY = 'ptts.player.v1';

interface PersistedPlayer { playlistId: string; itemId: string; segmentIndex: number; updatedAt: number }

class Player {
  status = $state<PlayerStatus>('idle');
  playlistId = $state('');
  itemId = $state('');
  segmentIndex = $state(0);
  segments = $state<Segment[]>([]);
  /** Learned chars/sec for the current engine+voice (rate-normalized). */
  cps = $state(14);
  /** Wall-clock ms when the current segment started (for intra-segment progress). */
  segmentStartedAt = $state(0);
  /** Estimated duration of the current segment in seconds. */
  segmentEstSec = $state(0);
  /** Ticks every 250ms while playing so progress UI updates. */
  nowTick = $state(Date.now());
  hasAudio = $state(false);
  audioFormat = $state('');
  /** Set by the UI layer: scroll/highlight, toasts. */
  onSegmentChange: ((segmentIndex: number) => void) | null = null;
  onError: ((message: string) => void) | null = null;
  onStatusChange: ((status: PlayerStatus) => void) | null = null;

  #runId = 0;
  #abort: AbortController | null = null;
  #ticker: ReturnType<typeof setInterval> | null = null;
  #audioEl: HTMLAudioElement | null = null;
  #audioUrl = '';
  #audioRecord: AudioRecord | null = null;
  #phononCache = new Map<string, Promise<Float32Array>>();

  // --- Derived helpers --------------------------------------------------------

  get currentSegment(): Segment | undefined {
    return this.segments[this.segmentIndex];
  }

  get sections(): { index: number; title: string; firstSegment: number }[] {
    const out: { index: number; title: string; firstSegment: number }[] = [];
    for (const s of this.segments) {
      if (!out.some((x) => x.index === s.sectionIndex)) {
        out.push({ index: s.sectionIndex, title: s.sectionTitle, firstSegment: s.index });
      }
    }
    return out;
  }

  get charsBefore(): number {
    return this.segments.slice(0, this.segmentIndex).reduce((n, s) => n + s.spoken.length, 0);
  }

  get totalChars(): number {
    return this.segments.reduce((n, s) => n + s.spoken.length, 0);
  }

  /** Elapsed seconds within the current segment (best estimate). */
  get segmentElapsedSec(): number {
    if (settings.engine === 'batch' && this.#audioEl) return this.#audioEl.currentTime;
    if (this.status !== 'playing' || !this.segmentStartedAt) return 0;
    return (this.nowTick - this.segmentStartedAt) / 1000;
  }

  get fractionWithinSegment(): number {
    if (settings.engine === 'batch' && this.#audioRecord) {
      const m = this.#audioRecord.manifest[this.segmentIndex];
      if (m && this.#audioEl) {
        return clamp01((this.#audioEl.currentTime - m.startSec) / Math.max(0.01, m.durationSec));
      }
      return 0;
    }
    if (this.segmentEstSec <= 0) return 0;
    return clamp01(this.segmentElapsedSec / this.segmentEstSec);
  }

  get itemFraction(): number {
    if (this.totalChars === 0) return 0;
    const cur = this.currentSegment?.spoken.length ?? 0;
    return clamp01((this.charsBefore + cur * this.fractionWithinSegment) / this.totalChars);
  }

  get itemRemainingSec(): number {
    const rate = settings.rates[settings.engine];
    const cur = this.currentSegment?.spoken.length ?? 0;
    const leftChars = cur * (1 - this.fractionWithinSegment)
      + this.segments.slice(this.segmentIndex + 1).reduce((n, s) => n + s.spoken.length, 0);
    return estimateSeconds(leftChars, this.cps, rate);
  }

  get itemTotalSec(): number {
    return estimateSeconds(this.totalChars, this.cps, settings.rates[settings.engine]);
  }

  // --- Persistence ------------------------------------------------------------

  saveState(): void {
    if (!this.itemId) return;
    const data: PersistedPlayer = {
      playlistId: this.playlistId, itemId: this.itemId,
      segmentIndex: this.segmentIndex, updatedAt: Date.now(),
    };
    try { localStorage.setItem(PLAYER_KEY, JSON.stringify(data)); } catch { /* ignore */ }
    void setPosition(this.itemId, this.segmentIndex);
  }

  async restore(): Promise<boolean> {
    try {
      const raw = localStorage.getItem(PLAYER_KEY);
      if (!raw) return false;
      const data = JSON.parse(raw) as PersistedPlayer;
      const item = await getItem(data.itemId);
      if (!item) return false;
      await this.openItem(item.playlistId, item.id, { segmentIndex: data.segmentIndex });
      return true;
    } catch {
      return false;
    }
  }

  // --- Item loading -------------------------------------------------------------

  async openItem(
    playlistId: string,
    itemId: string,
    opts: { segmentIndex?: number; autoplay?: boolean } = {},
  ): Promise<void> {
    this.stopInternal();
    this.playlistId = playlistId;
    this.itemId = itemId;
    this.segments = await listSegments(itemId);
    const saved = opts.segmentIndex ?? (await getPosition(itemId));
    this.segmentIndex = Math.min(Math.max(0, saved), Math.max(0, this.segments.length - 1));
    // No audio has started for this segment yet: progress stays put until it does.
    this.segmentStartedAt = 0;
    this.#audioRecord = (await getAudio(itemId)) ?? null;
    this.hasAudio = !!this.#audioRecord;
    this.audioFormat = this.#audioRecord?.format ?? '';
    await this.#refreshCps();
    this.#updateMediaSession();
    this.saveState();
    this.#notifySegment();
    if (opts.autoplay) await this.play();
    else this.#setStatus('paused');
  }

  async #refreshCps(): Promise<void> {
    const engine = settings.engine;
    const voice = engine === 'batch' ? settings.voices.phonon || settings.phononLang : settings.voices[engine];
    this.cps = await charsPerSec(engine, voice);
    const seg = this.currentSegment;
    this.segmentEstSec = seg ? estimateSeconds(seg.spoken.length, this.cps, settings.rates[engine]) : 0;
  }

  // --- Transport ----------------------------------------------------------------

  async play(): Promise<void> {
    if (!this.itemId || this.segments.length === 0) return;
    if (settings.engine === 'batch') {
      if (!this.#audioRecord) {
        this.onError?.('No pregenerated audio for this item yet. Use “Generate audio” in the playlist, or switch engine.');
        return;
      }
      await this.#playBatch();
      return;
    }
    this.#setStatus('playing');
    this.#startTicker();
    const runId = ++this.#runId;
    void this.#speakLoop(this.segmentIndex, runId);
  }

  pause(): void {
    this.#runId++;
    this.#abort?.abort();
    cancelSpeech();
    this.#audioEl?.pause();
    this.#stopTicker();
    this.saveState();
    this.#setStatus('paused');
  }

  async toggle(): Promise<void> {
    if (this.status === 'playing') this.pause();
    else await this.play();
  }

  /** Clear the current selection entirely (no item loaded). */
  clear(): void {
    this.stopInternal();
    this.#releaseAudioUrl();
    this.playlistId = '';
    this.itemId = '';
    this.segmentIndex = 0;
    this.segmentStartedAt = 0;
    this.segments = [];
    this.hasAudio = false;
    this.audioFormat = '';
    this.#audioRecord = null;
    this.#setStatus('idle');
    try { localStorage.removeItem(PLAYER_KEY); } catch { /* ignore */ }
  }

  /** Stop playback without changing the current position. */
  stopInternal(): void {
    this.#runId++;
    this.#abort?.abort();
    this.#abort = null;
    cancelSpeech();
    this.#audioEl?.pause();
    this.#stopTicker();
    this.#phononCache.clear();
  }

  async seekToSegment(index: number, autoplay = true): Promise<void> {
    if (!this.segments.length) return;
    const target = Math.min(Math.max(0, index), this.segments.length - 1);
    this.segmentIndex = target;
    this.saveState();
    this.#notifySegment();
    if (settings.engine === 'batch' && this.#audioRecord) {
      const m = this.#audioRecord.manifest[target];
      if (m && this.#audioEl) this.#audioEl.currentTime = m.startSec;
      if (autoplay) await this.#playBatch(target);
      return;
    }
    if (this.status === 'playing' && autoplay) {
      this.#runId++;
      this.#abort?.abort();
      cancelSpeech();
      this.#phononCache.clear();
      const runId = ++this.#runId;
      void this.#speakLoop(target, runId);
    } else if (autoplay) {
      await this.play();
    }
  }

  async seekToFraction(fraction: number): Promise<void> {
    if (settings.engine === 'batch' && this.#audioRecord && this.#audioEl) {
      const total = this.#audioRecord.manifest.reduce((n, m) => n + m.durationSec, 0);
      this.#audioEl.currentTime = clamp01(fraction) * total;
      return;
    }
    const targetChars = clamp01(fraction) * this.totalChars;
    let acc = 0;
    for (const s of this.segments) {
      if (acc + s.spoken.length >= targetChars) { await this.seekToSegment(s.index); return; }
      acc += s.spoken.length;
    }
    await this.seekToSegment(this.segments.length - 1);
  }

  async nextSection(): Promise<void> {
    const next = this.sections.find((s) => s.firstSegment > this.segmentIndex);
    if (next) await this.seekToSegment(next.firstSegment);
  }

  async prevSection(): Promise<void> {
    const cur = this.currentSegment;
    if (!cur) return;
    const own = this.sections.find((s) => s.index === cur.sectionIndex);
    if (own && this.segmentIndex > own.firstSegment + 0) {
      await this.seekToSegment(own.firstSegment);
      return;
    }
    const prev = [...this.sections].reverse().find((s) => s.index < cur.sectionIndex);
    if (prev) await this.seekToSegment(prev.firstSegment);
  }

  async nextItem(): Promise<void> {
    const items = await listItems(this.playlistId);
    const i = items.findIndex((x) => x.id === this.itemId);
    const next = items[i + 1];
    if (next) await this.openItem(this.playlistId, next.id, { autoplay: this.status === 'playing' });
  }

  async prevItem(): Promise<void> {
    const items = await listItems(this.playlistId);
    const i = items.findIndex((x) => x.id === this.itemId);
    const prev = items[i - 1];
    if (prev) await this.openItem(this.playlistId, prev.id, { autoplay: this.status === 'playing' });
  }

  /** Call after voice/rate/engine changes: refresh estimates, restart segment if playing. */
  async applySettingsChanged(): Promise<void> {
    await this.#refreshCps();
    if (this.status === 'playing') {
      const idx = this.segmentIndex;
      if (settings.engine === 'batch') {
        this.#audioEl?.pause();
        await this.seekToSegment(idx);
      } else {
        await this.seekToSegment(idx);
      }
    }
  }

  // --- SpeechSynthesis / Phonon loop ---------------------------------------------

  async #speakLoop(startIndex: number, runId: number): Promise<void> {
    let phonFallbackTried = false;
    for (let i = startIndex; i < this.segments.length; i++) {
      if (runId !== this.#runId) return;
      const seg = this.segments[i];
      if (!seg) break;
      this.segmentIndex = i;
      // The segment clock starts only when its audio actually starts
      // sounding (set below); synthesis latency must not move progress.
      this.segmentStartedAt = 0;
      this.segmentEstSec = estimateSeconds(seg.spoken.length, this.cps, settings.rates[settings.engine]);
      this.saveState();
      this.#notifySegment();

      const controller = new AbortController();
      this.#abort = controller;
      const startedAt = performance.now();
      let audioStartedAt = 0;
      const markAudioStarted = () => {
        audioStartedAt = performance.now();
        if (runId === this.#runId && this.segmentIndex === i) this.segmentStartedAt = Date.now();
      };
      try {
        if (settings.engine === 'phonon') {
          const playedSecs = await this.#playPhononSegment(seg, controller.signal, markAudioStarted);
          const secs = Math.max(0.1, playedSecs || (performance.now() - startedAt) / 1000);
          await recordStat(statKey('phonon', settings.voices.phonon), seg.spoken.length, secs, settings.rates.phonon);
        } else {
          await speakSpeech(seg.spoken, {
            voiceURI: settings.voices.speech,
            rate: settings.rates.speech,
            signal: controller.signal,
            onStart: markAudioStarted,
          });
          const from = audioStartedAt || startedAt;
          const secs = Math.max(0.1, (performance.now() - from) / 1000);
          await recordStat(statKey('speech', settings.voices.speech), seg.spoken.length, secs, settings.rates.speech);
        }
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return;
        if (runId !== this.#runId) return;
        const msg = e instanceof Error ? e.message : String(e);
        if (settings.engine === 'phonon' && !phonFallbackTried) {
          phonFallbackTried = true;
          this.onError?.(`Phonon TTS failed (${msg}). Falling back to device speech.`);
          updateSettings({ engine: 'speech' });
          await this.#refreshCps();
          i--; // retry this segment with SpeechSynthesis
          continue;
        }
        this.onError?.(`Playback stopped: ${msg}`);
        this.#setStatus('paused');
        this.#stopTicker();
        return;
      }
      if (runId !== this.#runId) return;
    }
    // Item finished: auto-advance within the playlist.
    this.#stopTicker();
    const items = await listItems(this.playlistId);
    const idx = items.findIndex((x) => x.id === this.itemId);
    const next = items[idx + 1];
    if (next) {
      await this.openItem(this.playlistId, next.id, { segmentIndex: 0, autoplay: true });
    } else {
      this.#setStatus('paused');
      this.segmentIndex = 0;
      this.saveState();
      this.#notifySegment();
    }
  }

  #phononKey(seg: Segment): string {
    return `${seg.itemId}:${seg.index}:${settings.voices.phonon}:${settings.phononLang}:${seg.spoken}`;
  }

  #prefetchPhonon(fromIndex: number): void {
    if (settings.engine !== 'phonon') return;
    for (let i = fromIndex; i < Math.min(fromIndex + 2, this.segments.length); i++) {
      const seg = this.segments[i];
      const key = this.#phononKey(seg);
      if (!this.#phononCache.has(key)) {
        const p = synthPhononSegment(seg.spoken, {
          voice: settings.voices.phonon, lang: settings.phononLang,
          rtfKey: statKey('phonon', settings.voices.phonon),
          cacheRef: settings.cacheDeviceAudio ? { itemId: seg.itemId, segmentIndex: seg.index } : undefined,
        });
        p.catch(() => this.#phononCache.delete(key));
        this.#phononCache.set(key, p);
      }
    }
  }

  /**
   * Synthesize one Phonon segment and play it. Resolves with the seconds of
   * audio actually played. `onAudioStarted` fires the moment the buffer
   * starts sounding so progress never counts synthesis time.
   */
  async #playPhononSegment(seg: Segment, signal: AbortSignal, onAudioStarted?: () => void): Promise<number> {
    const ctx = getAudioContext();
    if (ctx.state === 'suspended') await ctx.resume();
    this.#prefetchPhonon(seg.index + 1);
    const key = this.#phononKey(seg);
    let pcmPromise = this.#phononCache.get(key);
    if (!pcmPromise) {
      pcmPromise = synthPhononSegment(seg.spoken, {
        voice: settings.voices.phonon, lang: settings.phononLang, signal,
        rtfKey: statKey('phonon', settings.voices.phonon),
        cacheRef: settings.cacheDeviceAudio ? { itemId: seg.itemId, segmentIndex: seg.index } : undefined,
      });
    }
    const pcm = await pcmPromise;
    this.#phononCache.delete(key);
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const ttsRate = await import('./phonon').then((m) => m.loadPhonon(settings.phononLang)).catch(() => null);
    const sampleRate = ttsRate?.sampleRate ?? 24000;
    const buffer = pcmToBuffer(ctx, pcm, sampleRate);
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const playing = playBuffer(ctx, buffer, settings.rates.phonon, signal);
    this.segmentEstSec = playing.durationSec;
    onAudioStarted?.();
    await playing.finished;
    return playing.durationSec;
  }

  // --- Batch playback -------------------------------------------------------------

  async #ensureAudioEl(): Promise<HTMLAudioElement | null> {
    if (!this.#audioRecord) return null;
    if (!this.#audioEl) {
      this.#audioEl = new Audio();
      this.#audioEl.preload = 'auto';
      // Keep the voice's pitch constant as playbackRate changes tempo.
      try { this.#audioEl.preservesPitch = true; } catch { /* older engines */ }
      const el = this.#audioEl as HTMLAudioElement & { webkitPreservesPitch?: boolean };
      try { el.webkitPreservesPitch = true; } catch { /* non-Safari */ }
      this.#audioEl.addEventListener('timeupdate', () => this.#onBatchTimeUpdate());
      this.#audioEl.addEventListener('ended', () => {
        if (this.status === 'playing') void this.#onBatchEnded();
      });
    }
    if (this.#audioEl.dataset.itemId !== this.itemId) {
      this.#releaseAudioUrl();
      this.#audioUrl = URL.createObjectURL(this.#audioRecord.blob);
      this.#audioEl.src = this.#audioUrl;
      this.#audioEl.dataset.itemId = this.itemId;
      this.#audioEl.playbackRate = settings.rates.batch;
    }
    return this.#audioEl;
  }

  /**
   * Revoke the batch-audio object URL and detach it from the audio element.
   *
   * Without this, clearing the player or deleting the loaded item's audio
   * left the (possibly deleted) blob referenced by a live object URL until
   * the next batch playback happened to revoke it. Resetting `dataset`/
   * `src` here keeps `#ensureAudioEl` honest: its item check will rebuild
   * the source from the current record instead of trusting a dead URL.
   */
  #releaseAudioUrl(): void {
    if (this.#audioUrl) URL.revokeObjectURL(this.#audioUrl);
    this.#audioUrl = '';
    if (this.#audioEl) {
      this.#audioEl.pause();
      this.#audioEl.removeAttribute('src');
      this.#audioEl.dataset.itemId = '';
    }
  }

  async #playBatch(fromSegment?: number): Promise<void> {
    const el = await this.#ensureAudioEl();
    if (!el || !this.#audioRecord) return;
    el.playbackRate = settings.rates.batch;
    const idx = fromSegment ?? this.segmentIndex;
    const m = this.#audioRecord.manifest[idx];
    if (m && Math.abs(el.currentTime - m.startSec) > 0.05 && fromSegment !== undefined) {
      el.currentTime = m.startSec;
    }
    try {
      await el.play();
    } catch (e) {
      this.onError?.(`Could not play pregenerated audio: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    this.#setStatus('playing');
    this.#startTicker();
  }

  #onBatchTimeUpdate(): void {
    if (!this.#audioEl || !this.#audioRecord) return;
    // Manifest times and currentTime are both on the audio timeline
    // (playbackRate changes wall-clock speed, not media position).
    const et = this.#audioEl.currentTime;
    let current = this.segmentIndex;
    for (const m of this.#audioRecord.manifest) {
      if (et >= m.startSec) current = m.segmentIndex;
    }
    if (current !== this.segmentIndex) {
      this.segmentIndex = current;
      this.segmentStartedAt = Date.now();
      const m = this.#audioRecord.manifest[current];
      this.segmentEstSec = m ? m.durationSec / settings.rates.batch : 0;
      this.saveState();
      this.#notifySegment();
    }
  }

  async #onBatchEnded(): Promise<void> {
    this.#stopTicker();
    const items = await listItems(this.playlistId);
    const idx = items.findIndex((x) => x.id === this.itemId);
    const next = items[idx + 1];
    if (next) await this.openItem(this.playlistId, next.id, { segmentIndex: 0, autoplay: true });
    else {
      this.#setStatus('paused');
      this.segmentIndex = 0;
      if (this.#audioEl) this.#audioEl.currentTime = 0;
      this.saveState();
      this.#notifySegment();
    }
  }

  /** Pregenerate audio for an item (server `ptts`, or client Phonon). */
  async generateAudio(
    itemId: string,
    mode: 'server' | 'client',
    onProgress?: (progress: BatchGenerationProgress) => void,
  ): Promise<void> {
    const segs = await listSegments(itemId);
    const texts = segs.map((s) => s.spoken);
    let blob: Blob;
    let format: string;
    let manifest: AudioManifestEntry[];
    if (mode === 'server') {
      const startedAt = performance.now();
      const res = await generateBatchServer(texts, {
        lang: settings.phononLang, voice: settings.voices.batch || settings.voices.phonon || undefined,
        onProgress,
      });
      blob = res.blob;
      format = res.format;
      manifest = res.manifest;
      // Fold the server's wall-clock synthesis time (including encode and
      // transfer — an approximation) into the server batch RTF stat, kept
      // separate from the on-device one so Settings can show both speeds.
      const audioSec = manifest.reduce((n, m) => n + m.durationSec, 0);
      void recordRtf(batchRtfStatKey('server', settings.voices.batch), (performance.now() - startedAt) / 1000, audioSec)
        .catch(() => {});
    } else {
      const res = await generateBatchClient(texts, {
        lang: settings.phononLang,
        voice: settings.voices.batch || settings.voices.phonon || undefined,
        onProgress,
        rtfKey: batchRtfStatKey('device', settings.voices.batch),
        cacheItemId: settings.cacheDeviceAudio ? itemId : undefined,
      });
      blob = res.blob;
      format = res.format;
      manifest = [];
      let acc = 0;
      res.durationsSec.forEach((durationSec, i) => {
        manifest.push({ segmentIndex: segs[i]?.index ?? i, startSec: acc, durationSec });
        acc += durationSec;
      });
    }
    if (!manifest.length || manifest.length !== texts.length) {
      // Rebuild a proportional manifest from character counts (fallback).
      const totalChars = texts.reduce((n, t) => n + t.length, 0) || 1;
      let acc = 0;
      manifest = texts.map((t, i) => {
        const durationSec = (t.length / totalChars) * estimateSeconds(totalChars, this.cps, 1);
        const entry = { segmentIndex: segs[i]?.index ?? i, startSec: acc, durationSec };
        acc += durationSec;
        return entry;
      });
    } else {
      let acc = 0;
      manifest = manifest.map((m, i) => {
        const entry = { segmentIndex: segs[i]?.index ?? i, startSec: acc, durationSec: m.durationSec };
        acc += m.durationSec;
        return entry;
      });
    }
    // Learn from exact generated durations.
    const cpsGuess = await charsPerSec('batch', settings.voices.batch);
    void cpsGuess;
    for (let i = 0; i < texts.length; i++) {
      const d = manifest[i]?.durationSec ?? 0;
      if (d > 0) await recordStat(statKey('batch', settings.voices.batch), texts[i].length, d, 1);
    }
    await putAudio({
      itemId, blob, format,
      engineKey: `${mode}|${settings.voices.batch}|${settings.phononLang}`,
      manifest, createdAt: Date.now(),
    });
    if (mode === 'client') {
      // The assembled batch file is stored and canonical now, so drop the
      // per-segment copies it was built from instead of keeping the same
      // audio twice. Only after putAudio succeeds: a failed generation
      // keeps its cached segments for resume. Best-effort cleanup — the
      // audio is ready either way.
      const voice = settings.voices.batch || settings.voices.phonon || '';
      await deleteSegmentAudioForItemVoice(itemId, voice, settings.phononLang).catch(() => {});
    }
    if (itemId === this.itemId) {
      this.#audioRecord = (await getAudio(itemId)) ?? null;
      this.hasAudio = true;
      this.audioFormat = format;
      if (this.#audioEl) this.#audioEl.dataset.itemId = ''; // force src refresh
    }
  }

  async removeAudio(itemId: string): Promise<void> {
    await deleteAudio(itemId);
    if (itemId === this.itemId) {
      this.#audioRecord = null;
      this.hasAudio = false;
      this.audioFormat = '';
      this.#releaseAudioUrl();
    }
  }

  // --- Media Session ---------------------------------------------------------------

  initMediaSession(): void {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.setActionHandler('play', () => void this.play());
    navigator.mediaSession.setActionHandler('pause', () => this.pause());
    navigator.mediaSession.setActionHandler('nexttrack', () => void this.nextItem());
    navigator.mediaSession.setActionHandler('previoustrack', () => void this.prevItem());
    navigator.mediaSession.setActionHandler('seekto', (d) => {
      if (typeof d.fastSeek === 'number') void this.seekToFraction(d.fastSeek);
      else if (typeof d.seekTime === 'number' && this.itemTotalSec > 0) {
        void this.seekToFraction(d.seekTime / this.itemTotalSec);
      }
    });
  }

  #updateMediaSession(): void {
    if (!('mediaSession' in navigator)) return;
    const itemTitle = this.segments.length ? document.title : 'Playlist TTS';
    void itemTitle;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: this.#currentItemTitle || 'Playlist TTS',
        artist: 'Playlist TTS',
        album: 'Playlist TTS',
        artwork: [{ src: new URL('icons/icon-512.png', document.baseURI).href, sizes: '512x512', type: 'image/png' }],
      });
      navigator.mediaSession.playbackState = this.status === 'playing' ? 'playing' : 'paused';
    } catch { /* MediaMetadata unsupported in some embeds */ }
  }

  #currentItemTitle = '';

  setCurrentItemTitle(t: string): void {
    this.#currentItemTitle = t;
    this.#updateMediaSession();
  }

  // --- Internals ---------------------------------------------------------------------

  #setStatus(s: PlayerStatus): void {
    this.status = s;
    this.onStatusChange?.(s);
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.playbackState = s === 'playing' ? 'playing' : 'paused'; } catch { /* noop */ }
    }
  }

  #notifySegment(): void {
    this.onSegmentChange?.(this.segmentIndex);
  }

  #startTicker(): void {
    this.#stopTicker();
    this.nowTick = Date.now();
    this.#ticker = setInterval(() => { this.nowTick = Date.now(); }, 250);
  }

  #stopTicker(): void {
    if (this.#ticker) clearInterval(this.#ticker);
    this.#ticker = null;
  }
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));
}

export const player = new Player();
