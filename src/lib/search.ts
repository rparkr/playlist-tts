/**
 * Full-text search across all playlists (BM25 via MiniSearch, fuzzy).
 * Covers item title, item body text, and playlist title. The index is
 * rebuilt from IndexedDB contents on load and after mutations; library
 * sizes here are small enough that a rebuild is a non-event.
 */
import MiniSearch from 'minisearch';
import type { Item } from './types';

export interface SearchDoc {
  id: string;
  itemId: string;
  playlistId: string;
  title: string;
  playlistTitle: string;
  text: string;
}

export type SearchIndex = MiniSearch<SearchDoc>;

export function buildSearchIndex(entries: { item: Item; playlistTitle: string }[]): SearchIndex {
  const ms = new MiniSearch<SearchDoc>({
    fields: ['title', 'playlistTitle', 'text'],
    storeFields: ['itemId', 'playlistId', 'title', 'playlistTitle'],
    searchOptions: { boost: { title: 3, playlistTitle: 2, text: 1 }, fuzzy: 0.2, prefix: true },
  });
  ms.addAll(entries.map(({ item, playlistTitle }) => ({
    id: item.id,
    itemId: item.id,
    playlistId: item.playlistId,
    title: item.title,
    playlistTitle,
    text: item.markdown,
  })));
  return ms;
}

export interface SearchHit {
  itemId: string;
  playlistId: string;
  title: string;
  playlistTitle: string;
  score: number;
}

export function searchItems(index: SearchIndex, query: string): SearchHit[] {
  const q = query.trim();
  if (!q) return [];
  return index.search(q).map((r) => ({
    itemId: r.itemId,
    playlistId: r.playlistId,
    title: r.title,
    playlistTitle: r.playlistTitle,
    score: r.score,
  }));
}

/** Plain-text snippet around the first match of any query term. */
export function makeSnippet(markdown: string, query: string): string {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`_~[\]()-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const lower = plain.toLowerCase();
  let pos = -1;
  for (const t of terms) {
    const p = lower.indexOf(t);
    if (p !== -1 && (pos === -1 || p < pos)) pos = p;
  }
  if (pos === -1) return plain.slice(0, 160);
  const start = Math.max(0, pos - 60);
  return (start > 0 ? '…' : '') + plain.slice(start, start + 160) + '…';
}
