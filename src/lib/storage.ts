/**
 * Storage accounting and granular clearing.
 *
 * The browser's origin-wide estimate (`navigator.storage.estimate()`) lumps
 * everything together, which made a ~500 MB PWA look mysterious when the
 * segment-audio cache alone was only ~15 MB. This module breaks the total
 * down by owner so each part can be inspected and cleared on its own:
 *
 * - **Library text** — playlists/items/segments in IndexedDB (approximate:
 *   UTF-8 lengths of the stored strings).
 * - **Batch audio** — pregenerated per-item audio files in IndexedDB
 *   (`audio` store), labelled by format: client generation writes WAV
 *   (large), the server writes WebM/Opus (much smaller) or WAV.
 * - **Segment audio cache** — on-device Phonon segments in IndexedDB
 *   (`segmentAudio` store), tracked per item.
 * - **Cache API groups** — model files and other downloads, grouped by the
 *   cache they live in: Phonon TTS checkpoint/voices, LiteParse OCR models,
 *   service-worker WASM runtime files, remote article images, and anything
 *   else (PWA precache) as "other".
 *
 * Anything the estimate reports beyond the accounted parts is surfaced as
 * unaccounted browser bookkeeping rather than hidden.
 */
import {
  clearAllAudio,
  clearSegmentAudio,
  deleteSegmentAudioForItems,
  listAllItems,
  listAudioUsage,
  listPlaylists,
  listSegments,
  SEGMENT_AUDIO_MAX_BYTES,
  segmentAudioUsageByItem,
  type AudioUsage,
} from './db';
import { OCR_CACHE_NAME } from './liteparseModels';
import type { Item } from './types';

// Keep these in sync with the cache names in `vite.config.ts` (service
// worker runtime caches) and the phonon-tts package (`phonon-tts-v1`).
const PHONON_CACHE_PREFIX = 'phonon';
const WASM_CACHE_NAME = 'wasm-assets';
const REMOTE_IMAGES_CACHE_NAME = 'remote-images';

const encoder = new TextEncoder();

// --- Formatting ---------------------------------------------------------------

/**
 * Format a byte count compactly (`0 B`, `12.3 KB`, `509 MB`, `10.2 GB`).
 *
 * @param bytes - Byte count to format.
 * @returns Human-readable size using binary (1024-based) units.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i++) {
    value /= 1024;
    unit = units[i];
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

/**
 * Label a batch-audio record's format for display.
 *
 * Client generation produces `wav`; the server produces `webm` (Opus) when
 * its encoder is available and `wav` otherwise. The distinction matters
 * because a WAV file is several times larger than the same speech as Opus.
 *
 * @param usage - Batch-audio metadata (format string and/or blob MIME type).
 * @returns Short label such as `WAV` or `WebM/Opus`.
 */
export function formatAudioFormat(usage: { format: string; blobType?: string }): string {
  const haystack = `${usage.format} ${usage.blobType ?? ''}`.toLowerCase();
  if (haystack.includes('webm')) return 'WebM/Opus';
  if (haystack.includes('wav')) return 'WAV';
  if (haystack.includes('mpeg') || haystack.includes('mp3')) return 'MP3';
  if (haystack.includes('ogg')) return 'Ogg';
  if (haystack.includes('opus')) return 'Opus';
  const raw = usage.format.trim();
  return raw ? raw.toUpperCase() : 'audio';
}

// --- Cache API groups -----------------------------------------------------------

export type CacheGroupId = 'ttsModels' | 'ocrModels' | 'wasmEngines' | 'remoteImages';
export type CacheBreakdownId = CacheGroupId | 'other';

export interface CacheGroupUsage {
  id: CacheBreakdownId;
  label: string;
  description: string;
  bytes: number;
  entries: number;
}

export const CACHE_GROUP_META: Record<CacheBreakdownId, { label: string; description: string }> = {
  ttsModels: {
    label: 'Phonon TTS models',
    description: 'On-device speech checkpoint and voice files. Clearing forces a re-download on next use.',
  },
  ocrModels: {
    label: 'OCR models (LiteParse)',
    description: 'OCR model files for scanned PDFs and images. Clearing forces a re-download on next scanned document.',
  },
  wasmEngines: {
    label: 'WASM engine files',
    description: 'Phonon and LiteParse WebAssembly modules cached by the service worker.',
  },
  remoteImages: {
    label: 'Cached article images',
    description: 'Images from articles, kept so they stay viewable offline. They are re-cached as you read.',
  },
  other: {
    label: 'App shell & other caches',
    description: 'Service-worker precache (the app itself) and any other browser-held caches.',
  },
};

/**
 * Classify a Cache API cache name into its storage group.
 *
 * @param name - Cache name from `caches.keys()`.
 * @returns The owning group, or `other` for caches we do not clear.
 */
export function classifyCacheName(name: string): CacheBreakdownId {
  if (name === OCR_CACHE_NAME || name.includes('liteparse') || name.includes('ocria')) return 'ocrModels';
  if (name.includes(PHONON_CACHE_PREFIX)) return 'ttsModels';
  if (name === WASM_CACHE_NAME || name.includes('wasm')) return 'wasmEngines';
  if (name.includes(REMOTE_IMAGES_CACHE_NAME)) return 'remoteImages';
  return 'other';
}

/**
 * Size one cached response without retaining its body.
 *
 * Prefers the `content-length` header (present for model/WASM/precache
 * entries). Opaque responses (cross-origin images) hide headers, so fall
 * back to streaming the body and counting chunks — memory stays flat even
 * for the largest entries.
 *
 * @param res - Fresh response from `cache.match`.
 * @returns Body size in bytes (0 when neither header nor body is readable).
 */
async function responseSize(res: Response): Promise<number> {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > 0) return len;
  if (!res.body) return 0;
  const reader = res.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
    }
  } catch {
    return total;
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  return total;
}

/** Measure every entry in one cache (bytes + entry count). */
async function measureCache(name: string): Promise<{ bytes: number; entries: number }> {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  let bytes = 0;
  for (const key of keys) {
    const res = await cache.match(key).catch(() => undefined);
    if (res) bytes += await responseSize(res);
  }
  return { bytes, entries: keys.length };
}

async function measureCaches(): Promise<CacheGroupUsage[]> {
  const order: CacheBreakdownId[] = ['ttsModels', 'ocrModels', 'wasmEngines', 'remoteImages', 'other'];
  const byId = new Map<CacheBreakdownId, { bytes: number; entries: number }>(
    order.map((id) => [id, { bytes: 0, entries: 0 }]),
  );
  if (typeof caches !== 'undefined') {
    for (const name of await caches.keys().catch(() => [] as string[])) {
      const measured = await measureCache(name).catch(() => ({ bytes: 0, entries: 0 }));
      const group = byId.get(classifyCacheName(name))!;
      group.bytes += measured.bytes;
      group.entries += measured.entries;
    }
  }
  return order.map((id) => ({ id, ...byId.get(id)!, ...CACHE_GROUP_META[id] }));
}

/**
 * Clear one Cache API group (TTS models, OCR models, WASM files, or images).
 *
 * For TTS models the phonon-tts package's own `clearCache()` runs first
 * (it knows its cache name/version), then any matching caches are deleted
 * directly as a belt-and-braces fallback. Clearing only drops the
 * downloaded files: a model already loaded in memory keeps working until
 * the page reloads, and the next use re-downloads what it needs.
 *
 * @param id - Group to clear; `other` (app-shell precache) is refused so
 * the installed PWA keeps working offline.
 */
export async function clearCacheGroup(id: CacheGroupId): Promise<void> {
  if (typeof caches === 'undefined') return;
  if (id === 'ttsModels') {
    try {
      const mod = await import('phonon-tts');
      await mod.clearCache();
    } catch { /* fall through to the direct delete below */ }
  }
  const names = (await caches.keys()).filter((n) => classifyCacheName(n) === id);
  await Promise.all(names.map((n) => caches.delete(n)));
  if (id === 'remoteImages') remoteImageSizesPromise = null;
}

// --- Per-item image attribution ----------------------------------------------

const IMAGE_MD_RE = /!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;
const IMAGE_HTML_RE = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;

/**
 * Extract the remote image URLs referenced by an item's Markdown.
 *
 * Covers inline Markdown images and raw HTML `<img>` tags (both shapes the
 * ingest pipelines produce). `data:` URLs are excluded — those bytes live
 * in the library text itself, not in the remote-images cache.
 *
 * @param markdown - Item Markdown to scan.
 * @returns De-duplicated image URLs in first-seen order.
 */
export function markdownImageUrls(markdown: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const url = raw.trim();
    if (!url || url.startsWith('data:') || seen.has(url)) return;
    seen.add(url);
    out.push(url);
  };
  for (const m of markdown.matchAll(IMAGE_MD_RE)) add(m[1] ?? '');
  for (const m of markdown.matchAll(IMAGE_HTML_RE)) add(m[1] ?? '');
  return out;
}

let remoteImageSizesPromise: Promise<Map<string, number>> | null = null;

/**
 * Map every remote-images cache entry URL to its byte size (memoized).
 *
 * The sizes are measured once and reused for per-item attribution until
 * the images cache is cleared through `clearCacheGroup`.
 */
function remoteImageSizes(): Promise<Map<string, number>> {
  remoteImageSizesPromise ??= (async () => {
    const sizes = new Map<string, number>();
    if (typeof caches === 'undefined') return sizes;
    try {
      const cache = await caches.open(REMOTE_IMAGES_CACHE_NAME);
      for (const key of await cache.keys()) {
        const res = await cache.match(key).catch(() => undefined);
        if (res) sizes.set(key.url, await responseSize(res));
      }
    } catch { /* cache unavailable: sizes stay unknown (0) */ }
    return sizes;
  })();
  return remoteImageSizesPromise;
}

/** Resolve a Markdown image URL against the page URL for cache-key matching. */
function resolveUrl(raw: string): string {
  try {
    return new URL(raw, globalThis.location?.href).href;
  } catch {
    return raw;
  }
}

// --- Usage aggregation ---------------------------------------------------------

export interface ItemStorageUsage {
  itemId: string;
  batchAudio: { bytes: number; format: string; formatLabel: string; createdAt: number } | null;
  segmentAudio: { bytes: number; entries: number };
  /** Approximate stored text: item Markdown plus its segments' spoken text. */
  textBytes: number;
  /** Bytes of cached remote images this item's Markdown references. */
  imageBytes: number;
  imageEntries: number;
  /** Sum of the parts above (shared images count toward each referencing item). */
  totalBytes: number;
}

/** Approximate stored bytes for one item's text (Markdown + segment text). */
async function textBytesForItem(item: Item): Promise<number> {
  let bytes = encoder.encode(item.markdown).byteLength;
  for (const seg of await listSegments(item.id)) {
    bytes += encoder.encode(seg.spoken).byteLength + encoder.encode(seg.sectionTitle).byteLength;
  }
  return bytes;
}

/**
 * Report storage usage for the given items, split by kind.
 *
 * Batch-audio and segment-cache sizes are exact tracked bytes; text is the
 * UTF-8 length of the stored strings; cached-image bytes are attributed by
 * matching each item's Markdown image URLs against the remote-images
 * cache (an image shared by several items counts toward each of them).
 *
 * @param items - Items to report on (typically the active playlist's).
 * @returns Map from item id to its usage breakdown.
 */
export async function getItemStorageUsage(items: Item[]): Promise<Map<string, ItemStorageUsage>> {
  const [audioList, segByItem, imageSizes] = await Promise.all([
    listAudioUsage().catch(() => [] as AudioUsage[]),
    segmentAudioUsageByItem().catch(() => new Map<string, { bytes: number; entries: number }>()),
    remoteImageSizes(),
  ]);
  const audioByItem = new Map(audioList.map((a) => [a.itemId, a]));
  const out = new Map<string, ItemStorageUsage>();
  await Promise.all(items.map(async (item) => {
    const audio = audioByItem.get(item.id);
    const seg = segByItem.get(item.id) ?? { bytes: 0, entries: 0 };
    const textBytes = await textBytesForItem(item).catch(() => encoder.encode(item.markdown).byteLength);
    let imageBytes = 0;
    let imageEntries = 0;
    for (const url of markdownImageUrls(item.markdown)) {
      const size = imageSizes.get(resolveUrl(url));
      if (size !== undefined) {
        imageBytes += size;
        imageEntries += 1;
      }
    }
    const batchAudio = audio
      ? { bytes: audio.bytes, format: audio.format, formatLabel: formatAudioFormat(audio), createdAt: audio.createdAt }
      : null;
    out.set(item.id, {
      itemId: item.id,
      batchAudio,
      segmentAudio: seg,
      textBytes,
      imageBytes,
      imageEntries,
      totalBytes: (batchAudio?.bytes ?? 0) + seg.bytes + textBytes + imageBytes,
    });
  }));
  return out;
}

export interface StorageBreakdown {
  /** Origin-wide usage/quota from `navigator.storage.estimate()`, when available. */
  originUsage: number | null;
  originQuota: number | null;
  libraryTextBytes: number;
  batchAudio: { bytes: number; entries: number; wavEntries: number; webmEntries: number; otherEntries: number };
  segmentAudio: { bytes: number; entries: number; maxBytes: number };
  caches: CacheGroupUsage[];
  /** Estimate minus everything accounted for, clamped at 0; null when no estimate exists. */
  unaccountedBytes: number | null;
}

/**
 * Break the origin's total storage usage down by owner.
 *
 * Each part is measured independently and failures degrade to 0 for that
 * part (the UI still renders), except the origin estimate itself, which
 * the browser may not provide.
 *
 * @returns Full storage breakdown for the Settings storage section.
 */
export async function getStorageBreakdown(): Promise<StorageBreakdown> {
  const [estimate, audioList, segByItem, items, playlists, cacheGroups] = await Promise.all([
    (async () => {
      try {
        return await navigator.storage?.estimate?.();
      } catch {
        return undefined;
      }
    })(),
    listAudioUsage().catch(() => [] as AudioUsage[]),
    segmentAudioUsageByItem().catch(() => new Map<string, { bytes: number; entries: number }>()),
    listAllItems().catch(() => [] as Item[]),
    listPlaylists().catch(() => []),
    measureCaches(),
  ]);

  let libraryTextBytes = playlists.reduce((n, p) => n + encoder.encode(p.title).byteLength, 0);
  const textList = await Promise.all(items.map((item) => textBytesForItem(item).catch(() => 0)));
  libraryTextBytes += textList.reduce((n, b) => n + b, 0);

  let wavEntries = 0;
  let webmEntries = 0;
  let otherEntries = 0;
  for (const a of audioList) {
    const label = formatAudioFormat(a);
    if (label === 'WAV') wavEntries += 1;
    else if (label === 'WebM/Opus') webmEntries += 1;
    else otherEntries += 1;
  }
  const batchBytes = audioList.reduce((n, a) => n + a.bytes, 0);
  let segBytes = 0;
  let segEntries = 0;
  for (const seg of segByItem.values()) {
    segBytes += seg.bytes;
    segEntries += seg.entries;
  }
  const cacheBytes = cacheGroups.reduce((n, c) => n + c.bytes, 0);
  const originUsage = typeof estimate?.usage === 'number' ? estimate.usage : null;
  const accounted = libraryTextBytes + batchBytes + segBytes + cacheBytes;

  return {
    originUsage,
    originQuota: typeof estimate?.quota === 'number' && estimate.quota > 0 ? estimate.quota : null,
    libraryTextBytes,
    batchAudio: { bytes: batchBytes, entries: audioList.length, wavEntries, webmEntries, otherEntries },
    segmentAudio: { bytes: segBytes, entries: segEntries, maxBytes: SEGMENT_AUDIO_MAX_BYTES },
    caches: cacheGroups,
    unaccountedBytes: originUsage !== null ? Math.max(0, originUsage - accounted) : null,
  };
}

// --- Granular clearing -----------------------------------------------------------

/** Clear segment cache (db) — re-exported here so Settings has one import site. */
export { clearSegmentAudio };

/**
 * Delete every batch-generated audio file, leaving library text untouched.
 * Regenerable, but on-device WAV generation is slow — the UI labels the
 * button accordingly.
 */
export async function clearAllBatchAudio(): Promise<void> {
  await clearAllAudio();
}

/**
 * Clear the cached on-device segments for one item.
 *
 * @param itemId - Item whose segment cache entries should be removed.
 */
export async function clearSegmentAudioForItem(itemId: string): Promise<void> {
  await deleteSegmentAudioForItems([itemId]);
}
