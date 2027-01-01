/**
 * Lazy phonon-tts WASM adapter.
 *
 * The model runs in the library's own Web Worker. On GitHub Pages the page
 * is not cross-origin isolated (no COOP/COEP headers possible), so the
 * library falls back to a single CPU thread; that is accepted for v1.
 */
import { getSegmentAudio, putSegmentAudio, recordRtf } from './db';
import voiceMeta from './voiceMeta.json';
import type { PhononTTS } from 'phonon-tts';
import type { BatchGenerationProgress, SegmentAudioRef } from './types';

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

// --- Voice catalog -------------------------------------------------------------
//
// The default checkpoint bundles only its own `default` voice. The many
// other Phonon voices live in the public catalog repo
// `gradium/phonon-voices`: `voices.jsonl` lists each voice's name, language
// and `.safetensors` file, and a voice is used by registering its file with
// `tts.addVoice(name, url)` (fetched/cached by the library on first use).
// The server-side `ptts` package resolves the same catalog by name.

const CATALOG_URL = 'https://huggingface.co/gradium/phonon-voices/resolve/main/voices.jsonl';
const CATALOG_BASE = 'https://huggingface.co/gradium/phonon-voices/resolve/main';
const CATALOG_STORAGE_KEY = 'ptts.voiceCatalog.v1';

export interface CatalogVoice {
  name: string;
  language: string;
  /** Path inside the catalog repo, e.g. `voices/NbpkqMVS3CJeq2j8.safetensors`. */
  filename: string;
  description?: string;
  /** Catalog gender (`female`/`male` when the catalog says so). */
  gender?: string;
}

// --- Voice grouping -----------------------------------------------------------
//
// English voices are grouped by dialect (US/British), then gender, then
// alphabetically; other languages group by gender only (no dialect split
// in the metadata). Character voices are excluded. Dialect metadata comes
// from `voiceMeta.json`, derived from the legacy ocr-tts associations file.

interface VoiceMetaEntry { dialect: string; gender: string; character: boolean }

const VOICE_META = (voiceMeta as { voices?: Record<string, VoiceMetaEntry> }).voices ?? {};

const GENDER_ORDER: Record<string, number> = { female: 0, male: 1 };

const LANG_LABELS: Record<string, string> = {
  en: 'English', es: 'Spanish', de: 'German', fr: 'French', pt: 'Portuguese',
  it: 'Italian', ar: 'Arabic', hi: 'Hindi', sv: 'Swedish', ko: 'Korean',
  pl: 'Polish', nl: 'Dutch', fi: 'Finnish', no: 'Norwegian', ja: 'Japanese',
};

export interface VoiceGroup {
  label: string;
  voices: string[];
}

/**
 * Group voice names for the Settings dropdown: dialect → gender → name.
 * Character voices are filtered out unless `includeCharacters` is set.
 * Voices without dialect metadata land under their language label
 * (from `languages`, the name → language-code map), or `Other voices`
 * when unknown. Genders without metadata can be supplied via `genders`;
 * buckets without a gender go last within a dialect.
 */
export function groupVoices(
  names: string[],
  opts: {
    includeCharacters?: boolean;
    genders?: Record<string, string>;
    languages?: Record<string, string>;
  } = {},
): VoiceGroup[] {
  const metaOf = (n: string) => VOICE_META[n];
  const usable = names.filter((n) => {
    const m = metaOf(n);
    return opts.includeCharacters || !m?.character;
  });

  const dialectOrder = (d: string): number => {
    if (d === 'US English') return 0;
    if (d === 'British English') return 1;
    if (d === 'English') return 2;
    return 3;
  };
  const genderLabel = (g: string): string =>
    g === 'female' ? 'Female' : g === 'male' ? 'Male' : '';

  // dialect -> gender -> names
  const byDialect = new Map<string, Map<string, string[]>>();
  for (const name of usable) {
    const m = metaOf(name);
    const lang = opts.languages?.[name];
    const dialect = m?.dialect ?? (lang ? (LANG_LABELS[lang] ?? lang) : 'Other voices');
    const gender = (m?.gender || opts.genders?.[name] || '').toLowerCase();
    let byGender = byDialect.get(dialect);
    if (!byGender) { byGender = new Map(); byDialect.set(dialect, byGender); }
    const bucket = byGender.get(gender) ?? [];
    bucket.push(name);
    byGender.set(gender, bucket);
  }

  const groups: VoiceGroup[] = [];
  const dialects = [...byDialect.keys()].sort((a, b) => dialectOrder(a) - dialectOrder(b) || a.localeCompare(b));
  for (const dialect of dialects) {
    const byGender = byDialect.get(dialect)!;
    const genders = [...byGender.keys()].sort(
      (a, b) => (GENDER_ORDER[a] ?? 2) - (GENDER_ORDER[b] ?? 2),
    );
    for (const gender of genders) {
      const voices = [...byGender.get(gender)!].sort((a, b) => a.localeCompare(b));
      const label = genderLabel(gender) ? `${dialect} — ${genderLabel(gender)}` : dialect;
      groups.push({ label, voices });
    }
  }
  return groups;
}

let catalogCache: CatalogVoice[] | null = null;
let catalogPromise: Promise<CatalogVoice[]> | null = null;
const registering = new Map<string, Promise<void>>();

function storedCatalog(): CatalogVoice[] {
  try {
    const raw = localStorage.getItem(CATALOG_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as CatalogVoice[];
    return Array.isArray(parsed) ? parsed.filter((v) => v?.name && v?.filename) : [];
  } catch {
    return [];
  }
}

/** Catalog voices already known synchronously (memory or persisted copy). */
export function cachedCatalogVoices(): CatalogVoice[] {
  return catalogCache ?? storedCatalog();
}

/**
 * Fetch the Phonon voice catalog (persisted to localStorage so the list
 * survives offline reloads). Falls back to the persisted copy on failure.
 */
export function fetchCatalogVoices(): Promise<CatalogVoice[]> {
  if (catalogCache) return Promise.resolve(catalogCache);
  catalogPromise ??= (async () => {
    try {
      const res = await fetch(CATALOG_URL);
      if (!res.ok) throw new Error(`Voice catalog HTTP ${res.status}`);
      const text = await res.text();
      const voices: CatalogVoice[] = [];
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const d = JSON.parse(trimmed) as {
            name?: string; language?: string; filename?: string; description?: string;
            gender?: string;
          };
          if (d.name && d.filename) {
            voices.push({
              name: d.name,
              language: d.language ?? '',
              filename: d.filename,
              description: d.description,
              gender: d.gender,
            });
          }
        } catch { /* skip malformed lines */ }
      }
      if (!voices.length) throw new Error('Voice catalog was empty.');
      catalogCache = voices;
      try { localStorage.setItem(CATALOG_STORAGE_KEY, JSON.stringify(voices)); } catch { /* quota */ }
      return voices;
    } catch {
      const stored = storedCatalog();
      if (!stored.length) throw new Error('Could not load the Phonon voice catalog (offline?).');
      catalogCache = stored;
      return stored;
    } finally {
      catalogPromise = null;
    }
  })();
  return catalogPromise;
}

/**
 * Register a catalog voice with the loaded model (downloading its embedding
 * file on first use) so `stream(..., { voice })` can speak with it. Bundled
 * voices and unknown names are left alone.
 */
export async function ensureCatalogVoice(tts: PhononTTS, name?: string): Promise<void> {
  if (!name || tts.voices.includes(name)) return;
  let pending = registering.get(name);
  if (!pending) {
    pending = (async () => {
      const catalog = await fetchCatalogVoices();
      const entry = catalog.find((v) => v.name === name);
      if (!entry) throw new Error(`Unknown Phonon voice: ${name}`);
      await tts.addVoice(name, `${CATALOG_BASE}/${entry.filename}`);
    })();
    registering.set(name, pending);
    pending.catch(() => registering.delete(name));
  }
  await pending;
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
    onProgress?: (progress: BatchGenerationProgress) => void;
    /** Stats key under which per-segment synthesis RTF samples are recorded. */
    rtfKey?: string;
    /** Item whose segments populate/reuse the on-device segment cache, when set. */
    cacheItemId?: string;
  },
): Promise<ClientBatchResult> {
  const tts = await loadPhonon(opts.lang);
  const { encodeWav } = await import('phonon-tts');
  const parts: Float32Array[] = [];
  const durationsSec: number[] = [];
  const totalChars = texts.reduce((n, t) => n + t.length, 0);
  let charsDone = 0;
  for (let i = 0; i < texts.length; i++) {
    if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const pcm = await synthSegmentPcm(texts[i], {
      voice: opts.voice, lang: opts.lang, signal: opts.signal, rtfKey: opts.rtfKey,
      cacheRef: opts.cacheItemId ? { itemId: opts.cacheItemId, segmentIndex: i } : undefined,
    });
    parts.push(pcm);
    durationsSec.push(pcm.length / tts.sampleRate);
    charsDone += texts[i].length;
    opts.onProgress?.({ done: i + 1, total: texts.length, charsDone, totalChars });
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const all = new Float32Array(total);
  let off = 0;
  for (const p of parts) { all.set(p, off); off += p.length; }
  return { blob: encodeWav(all, tts.sampleRate), format: 'wav', durationsSec };
}

/**
 * Encode mono float PCM as a little-endian 16-bit PCM blob for the segment cache.
 *
 * @param pcm - Float samples in [-1, 1].
 * @returns Blob of packed little-endian samples.
 */
export function pcmFloatToPcm16Blob(pcm: Float32Array): Blob {
  const buffer = new ArrayBuffer(pcm.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < pcm.length; i++) {
    const clamped = Math.max(-1, Math.min(1, pcm[i] ?? 0));
    view.setInt16(i * 2, Math.round(clamped * 32767), true);
  }
  return new Blob([buffer], { type: 'application/octet-stream' });
}

/**
 * Decode a little-endian 16-bit PCM blob (see `pcmFloatToPcm16Blob`) to float PCM.
 *
 * @param blob - Packed little-endian samples.
 * @returns Float samples in [-1, 1].
 */
export async function pcmFloatFromPcm16Blob(blob: Blob): Promise<Float32Array> {
  const buffer = await blob.arrayBuffer();
  const view = new DataView(buffer);
  const out = new Float32Array(Math.floor(buffer.byteLength / 2));
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

/**
 * Synthesize one segment to mono PCM, honouring cancellation.
 *
 * When `rtfKey` is given, the wall-clock time spent in the synthesis
 * stream (excluding model load and one-time voice-file downloads) is
 * folded into that key's running-average real-time factor.
 *
 * When `cacheRef` is given, a matching cached segment (see `db`) is
 * returned without synthesizing (and without an RTF sample), and a
 * freshly synthesized segment is stored before returning. Caching is
 * best-effort: cache failures never fail synthesis.
 */
export async function synthSegmentPcm(
  text: string,
  opts: { voice?: string; lang?: string; signal?: AbortSignal; rtfKey?: string; cacheRef?: SegmentAudioRef },
): Promise<Float32Array> {
  const tts = await loadPhonon(opts.lang ?? 'en');
  const voice = opts.voice || '';
  const lang = opts.lang ?? 'en';
  if (opts.cacheRef) {
    try {
      const cached = await getSegmentAudio(opts.cacheRef, { text, voice, lang, sampleRate: tts.sampleRate });
      if (cached) return await pcmFloatFromPcm16Blob(cached.blob);
    } catch { /* cache is best-effort: fall through to synthesis */ }
  }
  await ensureCatalogVoice(tts, opts.voice || undefined);
  const chunks: Float32Array[] = [];
  const startedAt = performance.now();
  const stream = tts.stream(text, { voice: opts.voice || undefined, signal: opts.signal });
  for await (const pcm of stream) chunks.push(pcm);
  const total = chunks.reduce((n, c) => n + c.length, 0);
  if (opts.rtfKey) {
    const generationSec = (performance.now() - startedAt) / 1000;
    const audioSec = total / tts.sampleRate;
    void recordRtf(opts.rtfKey, generationSec, audioSec).catch(() => {});
  }
  const out = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  if (opts.cacheRef && total > 0) {
    try {
      await putSegmentAudio({
        ...opts.cacheRef, text, voice, lang,
        sampleRate: tts.sampleRate,
        blob: pcmFloatToPcm16Blob(out),
        durationSec: total / tts.sampleRate,
      });
    } catch { /* cache is best-effort: playback/generation continues uncached */ }
  }
  return out;
}
