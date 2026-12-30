/**
 * IndexedDB storage layer.
 *
 * Playlists/items/segments define the library; `audio` holds batch-generated
 * files plus their timing manifests; `kv` holds per-item resume positions;
 * `stats` holds learned speaking rates. Everything is local-first: the app
 * is fully usable offline once models are cached by their own loaders.
 */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { AudioRecord, Item, Playlist, Segment, TtsStat } from './types';

interface PttsDB extends DBSchema {
  playlists: { key: string; value: Playlist; indexes: { 'by-order': number } };
  items: { key: string; value: Item; indexes: { 'by-playlist': string } };
  segments: { key: string; value: Segment; indexes: { 'by-item': string } };
  audio: { key: string; value: AudioRecord };
  stats: { key: string; value: TtsStat };
  kv: { key: string; value: unknown };
}

let dbPromise: Promise<IDBPDatabase<PttsDB>> | null = null;

export function db(): Promise<IDBPDatabase<PttsDB>> {
  dbPromise ??= openDB<PttsDB>('playlist-tts', 2, {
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
      if (oldVersion >= 1 && d.objectStoreNames.contains('segments')) {
        d.deleteObjectStore('segments');
      }
      const segments = d.createObjectStore('segments', { keyPath: 'id' });
      segments.createIndex('by-item', 'itemId');
      if (!d.objectStoreNames.contains('audio')) d.createObjectStore('audio', { keyPath: 'itemId' });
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
  const tx = d.transaction(['playlists', 'items', 'segments', 'audio'], 'readwrite');
  await tx.objectStore('playlists').delete(id);
  for (const item of items) {
    await tx.objectStore('items').delete(item.id);
    const segs = await tx.objectStore('segments').index('by-item').getAllKeys(item.id);
    for (const k of segs) await tx.objectStore('segments').delete(k);
    await tx.objectStore('audio').delete(item.id);
  }
  await tx.done;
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
}

// --- Audio -------------------------------------------------------------------

export async function listAudioItemIds(): Promise<string[]> {
  return (await db()).getAllKeys('audio');
}

export async function getAudio(itemId: string): Promise<AudioRecord | undefined> {
  return (await db()).get('audio', itemId);
}

export async function putAudio(rec: AudioRecord): Promise<void> {
  await (await db()).put('audio', rec);
}

export async function deleteAudio(itemId: string): Promise<void> {
  await (await db()).delete('audio', itemId);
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
  const tx = d.transaction(['playlists', 'items', 'segments', 'audio', 'stats', 'kv'], 'readwrite');
  await tx.objectStore('playlists').clear();
  await tx.objectStore('items').clear();
  await tx.objectStore('segments').clear();
  await tx.objectStore('audio').clear();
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
