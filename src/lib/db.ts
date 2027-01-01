/**
 * IndexedDB storage layer.
 *
 * Playlists/items/segments define the library; `audio` holds batch-generated
 * files plus their timing manifests; `segmentAudio` holds cached on-device
 * Phonon segments; `kv` holds per-item resume positions;
 * `stats` holds learned speaking rates. Everything is local-first: the app
 * is fully usable offline once models are cached by their own loaders.
 */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { AudioRecord, Item, Playlist, Segment, SegmentAudioRecord, SegmentAudioRef, TtsStat } from './types';

interface PttsDB extends DBSchema {
  playlists: { key: string; value: Playlist; indexes: { 'by-order': number } };
  items: { key: string; value: Item; indexes: { 'by-playlist': string } };
  segments: { key: string; value: Segment; indexes: { 'by-item': string } };
  audio: { key: string; value: AudioRecord };
  segmentAudio: { key: string; value: SegmentAudioRecord; indexes: { 'by-item': string; 'by-lastUsed': number } };
  stats: { key: string; value: TtsStat };
  kv: { key: string; value: unknown };
}

let dbPromise: Promise<IDBPDatabase<PttsDB>> | null = null;

export function db(): Promise<IDBPDatabase<PttsDB>> {
  dbPromise ??= openDB<PttsDB>('playlist-tts', 3, {
    upgrade(d, oldVersion) {
      if (!d.objectStoreNames.contains('playlists')) {
        d.createObjectStore('playlists', { keyPath: 'id' });
      }
      if (!d.objectStoreNames.contains('items')) {
        const items = d.createObjectStore('items', { keyPath: 'id' });
        items.createIndex('by-playlist', 'playlistId');
      }
      // v1 mistakenly used autoIncrement + keyPath and explicit put() keys,
      // which IndexedDB rejects; recreate the store with in-line keys only.
      // Only v1 needs that: a v2 -> v3 upgrade must keep existing segments.
      if (oldVersion >= 1 && oldVersion < 2 && d.objectStoreNames.contains('segments')) {
        d.deleteObjectStore('segments');
      }
      if (!d.objectStoreNames.contains('segments')) {
        const segments = d.createObjectStore('segments', { keyPath: 'id' });
        segments.createIndex('by-item', 'itemId');
      }
      if (!d.objectStoreNames.contains('audio')) d.createObjectStore('audio', { keyPath: 'itemId' });
      if (!d.objectStoreNames.contains('segmentAudio')) {
        const segmentAudio = d.createObjectStore('segmentAudio', { keyPath: 'key' });
        segmentAudio.createIndex('by-item', 'itemId');
        segmentAudio.createIndex('by-lastUsed', 'lastUsedAt');
      }
      if (!d.objectStoreNames.contains('stats')) d.createObjectStore('stats', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
    },
  });
  return dbPromise;
}

const segKey = (s: Segment) => `${s.itemId}:${String(s.index).padStart(6, '0')}`;

// --- Playlists ---------------------------------------------------------------

export async function listPlaylists(): Promise<Playlist[]> {
  const all = await (await db()).getAll('playlists');
  return all.sort((a, b) => a.createdAt - b.createdAt);
}

export async function putPlaylist(p: Playlist): Promise<void> {
  await (await db()).put('playlists', p);
}

export async function deletePlaylist(id: string): Promise<void> {
  const d = await db();
  const items = await d.getAllFromIndex('items', 'by-playlist', id);
  const tx = d.transaction(['playlists', 'items', 'segments', 'audio', 'kv'], 'readwrite');
  await tx.objectStore('playlists').delete(id);
  for (const item of items) {
    await tx.objectStore('items').delete(item.id);
    const segs = await tx.objectStore('segments').index('by-item').getAllKeys(item.id);
    for (const k of segs) await tx.objectStore('segments').delete(k);
    await tx.objectStore('audio').delete(item.id);
    await tx.objectStore('kv').delete(`pos:${item.id}`);
  }
  await tx.done;
  await deleteSegmentAudioForItems(items.map((i) => i.id));
}

// --- Items & segments --------------------------------------------------------

export async function listItems(playlistId: string): Promise<Item[]> {
  const all = await (await db()).getAllFromIndex('items', 'by-playlist', playlistId);
  return all.sort((a, b) => a.order - b.order);
}

export async function listAllItems(): Promise<Item[]> {
  return (await (await db()).getAll('items')).sort((a, b) => a.createdAt - b.createdAt);
}

export async function getItem(id: string): Promise<Item | undefined> {
  return (await db()).get('items', id);
}

export async function listSegments(itemId: string): Promise<Segment[]> {
  const all = await (await db()).getAllFromIndex('segments', 'by-item', itemId);
  return all.sort((a, b) => a.index - b.index);
}

/** Insert an item together with its precomputed segments, in one transaction. */
export async function putItemWithSegments(item: Item, segments: Segment[]): Promise<void> {
  const d = await db();
  const tx = d.transaction(['items', 'segments'], 'readwrite');
  await tx.objectStore('items').put(item);
  const store = tx.objectStore('segments');
  const idx = store.index('by-item');
  for (const k of await idx.getAllKeys(item.id)) await store.delete(k);
  for (const s of segments) await store.put({ ...s, id: segKey(s) });
  await tx.done;
}

/** Update an item record without touching its segments (rename/reorder). */
export async function putItem(item: Item): Promise<void> {
  await (await db()).put('items', item);
}

export async function deleteItem(id: string): Promise<void> {
  const d = await db();
  const tx = d.transaction(['items', 'segments', 'audio', 'kv'], 'readwrite');
  await tx.objectStore('items').delete(id);
  const store = tx.objectStore('segments');
  for (const k of await store.index('by-item').getAllKeys(id)) await store.delete(k);
  await tx.objectStore('audio').delete(id);
  await tx.objectStore('kv').delete(`pos:${id}`);
  await tx.done;
  await deleteSegmentAudioForItems([id]);
}

// --- Audio -------------------------------------------------------------------

export async function listAudioItemIds(): Promise<string[]> {
  return (await db()).getAllKeys('audio');
}

export async function getAudio(itemId: string): Promise<AudioRecord | undefined> {
  return (await db()).get('audio', itemId);
}

export async function putAudio(rec: AudioRecord): Promise<void> {
  await (await db()).put('audio', { ...rec, byteSize: rec.byteSize ?? rec.blob.size });
}

/** One batch-audio file's size/format metadata, without exposing its blob. */
export interface AudioUsage {
  itemId: string;
  bytes: number;
  format: string;
  blobType: string;
  createdAt: number;
}

/**
 * Report every batch-audio file's size and format.
 *
 * Sizes come from the `byteSize` written by `putAudio` (falling back to
 * `blob.size` for records written before it was tracked), so callers can
 * show per-item storage without holding whole audio files in memory.
 *
 * @returns Size/format metadata for each item that has batch audio.
 */
export async function listAudioUsage(): Promise<AudioUsage[]> {
  const recs = await (await db()).getAll('audio');
  return recs.map((r) => ({
    itemId: r.itemId,
    bytes: r.byteSize ?? r.blob.size,
    format: r.format,
    blobType: r.blob.type,
    createdAt: r.createdAt,
  }));
}

/** Delete every batch-generated audio file (library text is untouched). */
export async function clearAllAudio(): Promise<void> {
  await (await db()).clear('audio');
}

export async function deleteAudio(itemId: string): Promise<void> {
  await (await db()).delete('audio', itemId);
}

// --- On-device segment audio cache -------------------------------------------
//
// Segments synthesized on this device (Phonon streaming playback and
// client-side batch generation) are cached here as 16-bit PCM blobs so
// replaying or jumping back to a segment needs no re-synthesis, and an
// interrupted batch generation can resume. Server-generated batch audio
// is not cached here — the complete file already lives in `audio` above.

/** `kv` key holding the tracked total size of the segment-audio cache. */
const SEGMENT_AUDIO_BYTES_KEY = 'segmentAudioBytes';

/** Maximum tracked size of the segment-audio cache (about 90 minutes of 24 kHz PCM16). */
export const SEGMENT_AUDIO_MAX_BYTES = 256 * 1024 * 1024;

/** Build the store key for one cached segment under one voice/language. */
function segmentAudioKey(ref: SegmentAudioRef, voice: string, lang: string): string {
  return ['v1', ref.itemId, String(ref.segmentIndex), voice, lang].map(encodeURIComponent).join('|');
}

/** Delete one tracked segment record and fold its size out of the cache total. */
async function deleteSegmentAudioRecord(rec: SegmentAudioRecord): Promise<void> {
  const d = await db();
  const tx = d.transaction(['segmentAudio', 'kv'], 'readwrite');
  await tx.objectStore('segmentAudio').delete(rec.key);
  const kv = tx.objectStore('kv');
  const total = await kv.get(SEGMENT_AUDIO_BYTES_KEY);
  await kv.put(Math.max(0, (typeof total === 'number' ? total : 0) - rec.byteSize), SEGMENT_AUDIO_BYTES_KEY);
  await tx.done;
}

/**
 * Look up a cached segment, if it still matches the expected segment.
 *
 * A record whose text or sample rate no longer matches (the segment was
 * edited, or the model changed) is deleted and reported as a miss, so
 * stale audio can never play. Hits refresh `lastUsedAt` (at most once a
 * minute) for LRU eviction.
 *
 * @param ref - Item/segment the audio belongs to.
 * @param expected - Text, voice, language, and sample rate it must match.
 * @returns The cached record, or `undefined` on a miss.
 */
export async function getSegmentAudio(
  ref: SegmentAudioRef,
  expected: { text: string; voice: string; lang: string; sampleRate: number },
): Promise<SegmentAudioRecord | undefined> {
  const key = segmentAudioKey(ref, expected.voice, expected.lang);
  const d = await db();
  const rec = await d.get('segmentAudio', key);
  if (!rec) return undefined;
  if (rec.text !== expected.text || rec.sampleRate !== expected.sampleRate) {
    await deleteSegmentAudioRecord(rec);
    return undefined;
  }
  const now = Date.now();
  if (now - rec.lastUsedAt > 60_000) await d.put('segmentAudio', { ...rec, lastUsedAt: now });
  return rec;
}

/**
 * Store one synthesized segment in the cache, evicting least-recently-used
 * entries until the tracked total is back under `SEGMENT_AUDIO_MAX_BYTES`.
 *
 * @param input - Segment fields; key, size, and timestamps are filled in here.
 */
export async function putSegmentAudio(
  input: Omit<SegmentAudioRecord, 'key' | 'byteSize' | 'createdAt' | 'lastUsedAt'>,
): Promise<void> {
  const now = Date.now();
  const record: SegmentAudioRecord = {
    ...input,
    key: segmentAudioKey(input, input.voice, input.lang),
    byteSize: input.blob.size,
    createdAt: now,
    lastUsedAt: now,
  };
  const d = await db();
  const tx = d.transaction(['segmentAudio', 'kv'], 'readwrite');
  const store = tx.objectStore('segmentAudio');
  const kv = tx.objectStore('kv');
  const existing = await store.get(record.key);
  const prevTotal = await kv.get(SEGMENT_AUDIO_BYTES_KEY);
  let total = (typeof prevTotal === 'number' ? prevTotal : 0) - (existing?.byteSize ?? 0) + record.byteSize;
  await store.put(record);
  while (total > SEGMENT_AUDIO_MAX_BYTES) {
    const cursor = await store.index('by-lastUsed').openCursor();
    if (!cursor) break;
    const victim: SegmentAudioRecord = cursor.value;
    if (victim.key === record.key) break; // only the just-written entry is left over the cap
    await cursor.delete();
    total -= victim.byteSize;
  }
  await kv.put(total, SEGMENT_AUDIO_BYTES_KEY);
  await tx.done;
}

/**
 * Delete every cached segment belonging to the given items, adjusting the
 * tracked cache total.
 *
 * @param itemIds - Items whose cached segments should be removed.
 */
export async function deleteSegmentAudioForItems(itemIds: string[]): Promise<void> {
  if (!itemIds.length) return;
  const d = await db();
  const tx = d.transaction(['segmentAudio', 'kv'], 'readwrite');
  const store = tx.objectStore('segmentAudio');
  const kv = tx.objectStore('kv');
  let freed = 0;
  for (const itemId of itemIds) {
    let cursor = await store.index('by-item').openCursor(itemId);
    while (cursor) {
      freed += (cursor.value as SegmentAudioRecord).byteSize;
      await cursor.delete();
      cursor = await cursor.continue();
    }
  }
  const total = await kv.get(SEGMENT_AUDIO_BYTES_KEY);
  await kv.put(Math.max(0, (typeof total === 'number' ? total : 0) - freed), SEGMENT_AUDIO_BYTES_KEY);
  await tx.done;
}

/**
 * Delete cached segments for one item under one voice/language, adjusting
 * the tracked cache total.
 *
 * Used after client-side batch generation completes: the assembled batch
 * file becomes the canonical copy, so keeping the same segments in the
 * cache would store the same audio twice. Other voices' cached segments
 * for the item are left alone.
 *
 * @param itemId - Item whose cached segments should be removed.
 * @param voice - Effective voice the segments were synthesized with.
 * @param lang - Language code the segments were synthesized under.
 */
export async function deleteSegmentAudioForItemVoice(itemId: string, voice: string, lang: string): Promise<void> {
  const d = await db();
  const tx = d.transaction(['segmentAudio', 'kv'], 'readwrite');
  const store = tx.objectStore('segmentAudio');
  const kv = tx.objectStore('kv');
  let freed = 0;
  let cursor = await store.index('by-item').openCursor(itemId);
  while (cursor) {
    const rec = cursor.value as SegmentAudioRecord;
    if (rec.voice === voice && rec.lang === lang) {
      freed += rec.byteSize;
      await cursor.delete();
    }
    cursor = await cursor.continue();
  }
  if (freed > 0) {
    const total = await kv.get(SEGMENT_AUDIO_BYTES_KEY);
    await kv.put(Math.max(0, (typeof total === 'number' ? total : 0) - freed), SEGMENT_AUDIO_BYTES_KEY);
  }
  await tx.done;
}

/** Empty the segment-audio cache and reset its tracked size to zero. */
export async function clearSegmentAudio(): Promise<void> {
  const d = await db();
  const tx = d.transaction(['segmentAudio', 'kv'], 'readwrite');
  await tx.objectStore('segmentAudio').clear();
  await tx.objectStore('kv').delete(SEGMENT_AUDIO_BYTES_KEY);
  await tx.done;
}

/**
 * Report cached segment-audio size/count per item.
 *
 * Sums the tracked `byteSize` of every record; blobs are never read, so
 * this stays cheap even when the cache is full.
 *
 * @returns Map from item id to its cached bytes and segment count. Items
 * with no cached segments are absent.
 */
export async function segmentAudioUsageByItem(): Promise<Map<string, { bytes: number; entries: number }>> {
  const out = new Map<string, { bytes: number; entries: number }>();
  const store = (await db()).transaction('segmentAudio').objectStore('segmentAudio');
  let cursor = await store.openCursor();
  while (cursor) {
    const rec = cursor.value as SegmentAudioRecord;
    const cur = out.get(rec.itemId) ?? { bytes: 0, entries: 0 };
    cur.bytes += rec.byteSize;
    cur.entries += 1;
    out.set(rec.itemId, cur);
    cursor = await cursor.continue();
  }
  return out;
}

/**
 * Report the segment-audio cache's tracked size and entry count.
 *
 * @returns Total cached bytes and number of cached segments.
 */
export async function segmentAudioUsage(): Promise<{ bytes: number; entries: number }> {
  const d = await db();
  const total = await d.get('kv', SEGMENT_AUDIO_BYTES_KEY);
  const keys = await d.getAllKeys('segmentAudio');
  return { bytes: typeof total === 'number' ? total : 0, entries: keys.length };
}

// --- Resume positions --------------------------------------------------------

export async function getPosition(itemId: string): Promise<number> {
  const v = await (await db()).get('kv', `pos:${itemId}`);
  return typeof v === 'number' ? v : 0;
}

export async function setPosition(itemId: string, segmentIndex: number): Promise<void> {
  await (await db()).put('kv', segmentIndex, `pos:${itemId}`);
}

// --- Wipe ----------------------------------------------------------------------

export async function clearAllData(): Promise<void> {
  const d = await db();
  const tx = d.transaction(['playlists', 'items', 'segments', 'audio', 'segmentAudio', 'stats', 'kv'], 'readwrite');
  await tx.objectStore('playlists').clear();
  await tx.objectStore('items').clear();
  await tx.objectStore('segments').clear();
  await tx.objectStore('audio').clear();
  await tx.objectStore('segmentAudio').clear();
  await tx.objectStore('stats').clear();
  await tx.objectStore('kv').clear();
  await tx.done;
}

// --- Learned speaking-rate stats ---------------------------------------------

export async function getStat(key: string): Promise<TtsStat | undefined> {
  return (await db()).get('stats', key);
}

/** Fold an observed (chars, seconds, rate) sample into the moving average. */
export async function recordStat(key: string, chars: number, seconds: number, rate: number): Promise<void> {
  if (chars <= 0 || seconds <= 0.2 || rate <= 0) return;
  const d = await db();
  const prev = await d.get('stats', key);
  const observed = chars / seconds / rate; // normalized to rate 1.0
  const samples = (prev?.samples ?? 0) + 1;
  // Incremental mean, capped influence once we have ~10 samples.
  const alpha = 1 / Math.min(samples, 10);
  const charsPerSec = prev && prev.charsPerSec > 0
    ? prev.charsPerSec + (observed - prev.charsPerSec) * alpha
    : observed;
  // Preserve any RTF average recorded for this key (synthesis timing is
  // recorded separately, often just before this playback sample lands).
  const rtfFields = prev?.rtf != null ? { rtf: prev.rtf, rtfSamples: prev.rtfSamples } : {};
  await d.put('stats', { key, charsPerSec, samples, ...rtfFields });
}

/**
 * Fold one real-time-factor sample into the running average for a key.
 * The sample is `audioSec / generationSec`: how many seconds of audio one
 * wall-clock second of synthesis produced (1.0× = realtime, >1× = faster).
 */
export async function recordRtf(key: string, generationSec: number, audioSec: number): Promise<void> {
  if (generationSec <= 0.05 || audioSec <= 0.2) return;
  const sample = audioSec / generationSec;
  if (!Number.isFinite(sample) || sample <= 0) return;
  const d = await db();
  const prev = await d.get('stats', key);
  const rtfSamples = (prev?.rtfSamples ?? 0) + 1;
  const alpha = 1 / Math.min(rtfSamples, 10);
  const rtf = prev?.rtf != null ? prev.rtf + (sample - prev.rtf) * alpha : sample;
  await d.put('stats', {
    key,
    charsPerSec: prev?.charsPerSec ?? 0,
    samples: prev?.samples ?? 0,
    rtf,
    rtfSamples,
  });
}
