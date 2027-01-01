/**
 * Item ingestion: paste, file upload (text/PDF/image), and URL (article,
 * remote PDF, YouTube). Every path ends in Markdown + segments in IndexedDB.
 */
import { deleteAudio, getItem, listItems, listSegments, putItemWithSegments, setPosition } from './db';
import { parsePdfToMarkdown } from './liteparse';
import {
  fetchArticle,
  fetchPdfBytes,
  fetchYoutube,
  hasServer,
  parsePdfUrlViaServer,
  parsePdfViaServer,
  type FetchedArticle,
} from './server';
import { settings } from './settings.svelte';
import { segmentize, titleFromMarkdown } from './text';
import { newId, type Item, type SourceType } from './types';

export interface CreateOpts {
  playlistId: string;
  markdown: string;
  sourceType: SourceType;
  title?: string;
  sourceUrl?: string;
  articleFocus?: boolean;
  filename?: string;
}

export async function createItem(opts: CreateOpts): Promise<Item> {
  const id = newId('item_');
  const siblings = await listItems(opts.playlistId);
  const maxOrder = siblings.reduce((m, i) => Math.max(m, i.order), 0);
  const fallbackTitle = opts.filename?.replace(/\.[^.]+$/, '') || 'Untitled';
  const item: Item = {
    id,
    playlistId: opts.playlistId,
    order: maxOrder + 1,
    title: opts.title?.trim() || titleFromMarkdown(opts.markdown, fallbackTitle),
    sourceType: opts.sourceType,
    sourceUrl: opts.sourceUrl,
    articleFocus: opts.articleFocus,
    filename: opts.filename,
    markdown: opts.markdown,
    createdAt: Date.now(),
  };
  const segments = segmentize(opts.markdown, id);
  await putItemWithSegments(item, segments);
  await setPosition(id, 0);
  return item;
}

export async function addTextFile(file: File, playlistId: string): Promise<Item> {
  const markdown = await file.text();
  return createItem({
    playlistId, markdown, sourceType: 'upload', filename: file.name,
    title: file.name.replace(/\.[^.]+$/, ''),
  });
}

export async function addPaste(text: string, playlistId: string, title?: string): Promise<Item> {
  return createItem({ playlistId, markdown: text, sourceType: 'paste', title });
}

/** True when the user opted into server-backed parsing and a server is configured */
function serverParsingEnabled(): boolean {
  return settings.serverPdfParsing && hasServer();
}

/** Stored toggle value from what the server actually applied (`focused` only counts as on; fallbacks degrade gracefully). */
function appliedArticleFocus(fetched: FetchedArticle, fallback: boolean): boolean {
  return fetched.articleMode ? fetched.articleMode === 'focused' : (fetched.articleFocusApplied ?? fallback);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Parse PDF/image bytes, preferring the server (native, all-core) when enabled and falling back to on-device LiteParse on any failure. */
async function parseBytesPreferringServer(
  bytes: Uint8Array,
  onProgress?: (m: string) => void,
): Promise<string> {
  if (serverParsingEnabled()) {
    onProgress?.('Parsing this file on the server…');
    try {
      return await parsePdfViaServer(bytes, onProgress);
    } catch (e) {
      onProgress?.(`Server parsing failed (${errMsg(e)}); parsing on this device instead…`);
    }
  }
  return parsePdfToMarkdown(bytes, onProgress);
}

export async function addPdfBytes(
  bytes: Uint8Array,
  opts: {
    playlistId: string;
    filename?: string;
    sourceUrl?: string;
    onProgress?: (m: string) => void;
    /** Set false when a server parse was already attempted (and failed) for these bytes. */
    preferServer?: boolean;
  },
): Promise<Item> {
  const markdown = opts.preferServer === false
    ? await parsePdfToMarkdown(bytes, opts.onProgress)
    : await parseBytesPreferringServer(bytes, opts.onProgress);
  return createItem({
    playlistId: opts.playlistId,
    markdown,
    sourceType: opts.sourceUrl ? 'pdf' : 'upload',
    filename: opts.filename,
    sourceUrl: opts.sourceUrl,
  });
}

export async function addUploadFile(
  file: File,
  playlistId: string,
  onProgress?: (m: string) => void,
): Promise<Item> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.pdf') || file.type === 'application/pdf' || file.type.startsWith('image/')) {
    return addPdfBytes(new Uint8Array(await file.arrayBuffer()), {
      playlistId, filename: file.name, onProgress,
    });
  }
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt') || file.type.startsWith('text/')) {
    return addTextFile(file, playlistId);
  }
  throw new Error(`Unsupported file type: ${file.name}. Use .md, .txt, .pdf, or an image.`);
}

export function isYoutubeUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /(^|\.)youtube\.com$/.test(u.hostname) || u.hostname === 'youtu.be';
  } catch {
    return false;
  }
}

export function looksLikePdfUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith('.pdf');
  } catch {
    return false;
  }
}

export async function addFromUrl(
  url: string,
  playlistId: string,
  onProgress?: (m: string) => void,
): Promise<Item> {
  const clean = url.trim();
  if (!clean) throw new Error('Enter a URL.');
  if (isYoutubeUrl(clean)) {
    if (!hasServer()) throw new Error('YouTube ingestion needs the companion server. Add its URL in Settings.');
    onProgress?.('Fetching transcript…');
    const t = await fetchYoutube(clean);
    return createItem({
      playlistId, markdown: t.markdown, sourceType: 'youtube',
      title: t.title, sourceUrl: t.sourceUrl || clean,
    });
  }
  if (looksLikePdfUrl(clean)) {
    if (!hasServer()) throw new Error('Remote PDFs need the companion server (to bypass CORS). Add its URL in Settings.');
    if (serverParsingEnabled()) {
      onProgress?.('Parsing PDF on the server…');
      try {
        const markdown = await parsePdfUrlViaServer(clean, onProgress);
        return createItem({ playlistId, markdown, sourceType: 'pdf', sourceUrl: clean });
      } catch (e) {
        onProgress?.(`Server parsing failed (${errMsg(e)}); downloading for on-device parsing…`);
      }
    }
    onProgress?.('Downloading PDF…');
    const bytes = await fetchPdfBytes(clean);
    // preferServer is false: a URL-mode server parse above already failed (or
    // server parsing is off), so don't upload the same document right back.
    return addPdfBytes(bytes, { playlistId, sourceUrl: clean, onProgress, preferServer: false });
  }
  if (hasServer()) {
    onProgress?.('Fetching article…');
    const a = await fetchArticle(clean);
    return createItem({
      playlistId, markdown: a.markdown, sourceType: 'url',
      title: a.title, sourceUrl: a.sourceUrl || clean,
      articleFocus: appliedArticleFocus(a, true),
    });
  }
  // No server: best-effort direct fetch (works only for CORS-open sites).
  onProgress?.('Fetching page directly (no server configured)…');
  try {
    const res = await fetch(clean);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const { title, markdown } = htmlToBasicMarkdown(html, clean);
    return createItem({ playlistId, markdown, sourceType: 'url', title, sourceUrl: clean, articleFocus: false });
  } catch (e) {
    throw new Error(
      `Could not fetch that page directly (${e instanceof Error ? e.message : 'network error'}). ` +
      'Most sites block direct browser fetches (CORS) — configure the companion server in Settings.',
    );
  }
}

/**
 * Re-fetch a URL article in the requested focus mode, replacing its text in
 * place. The item's ID, playlist, order, and current title are preserved;
 * segments are regenerated, pregenerated audio is discarded as stale, and
 * the saved position resets to the start. Throws without touching the item
 * when the article cannot be refetched.
 */
export async function refetchArticleItem(item: Item, articleFocus: boolean): Promise<Item> {
  if (item.sourceType !== 'url' || !item.sourceUrl?.trim()) {
    throw new Error('Only URL-fetched articles can be re-fetched.');
  }
  if (!hasServer()) throw new Error('Re-fetching articles needs the companion server. Add its URL in Settings.');
  const fetched = await fetchArticle(item.sourceUrl, { articleFocus });
  const updated: Item = {
    ...item,
    markdown: fetched.markdown,
    sourceUrl: fetched.sourceUrl || item.sourceUrl,
    articleFocus: appliedArticleFocus(fetched, articleFocus),
  };
  const segments = segmentize(updated.markdown, updated.id);
  await putItemWithSegments(updated, segments);
  await deleteAudio(updated.id);
  await setPosition(updated.id, 0);
  return updated;
}

/** Rename an item's title (segments unaffected). */
export async function renameItem(item: Item, title: string): Promise<Item> {
  const updated = { ...item, title };
  const { listSegments } = await import('./db');
  const segs = await listSegments(item.id);
  await putItemWithSegments(updated, segs);
  return updated;
}

export async function getItemFresh(id: string): Promise<Item | undefined> {
  return getItem(id);
}

// --- Minimal HTML → Markdown fallback (server-less direct fetch) -------------

function htmlToBasicMarkdown(html: string, baseUrl: string): { title: string; markdown: string } {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const title = doc.title?.trim() || doc.querySelector('h1')?.textContent?.trim() || baseUrl;
  const root = doc.querySelector('article') ?? doc.querySelector('main') ?? doc.body ?? doc.documentElement;
  const lines: string[] = [];

  const inline = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const el = node as Element;
    const inner = [...el.childNodes].map(inline).join('');
    switch (el.tagName) {
      case 'STRONG': case 'B': return `**${inner}**`;
      case 'EM': case 'I': return `*${inner}*`;
      case 'CODE': return '`' + inner + '`';
      case 'A': {
        const href = el.getAttribute('href');
        if (!href) return inner;
        try { return `[${inner}](${new URL(href, baseUrl).href})`; } catch { return inner; }
      }
      case 'IMG': {
        const alt = el.getAttribute('alt') ?? '';
        const src = el.getAttribute('src');
        if (!src) return alt;
        try {
          return `![${alt}](${new URL(src, baseUrl).href})`;
        } catch {
          return alt;
        }
      }
      case 'BR': return '\n';
      default: return inner;
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) { lines.push(`${'#'.repeat(Number(tag[1]))} ${inline(el).trim()}\n`); return; }
    if (tag === 'P' || tag === 'BLOCKQUOTE') { lines.push(inline(el).trim() + '\n'); return; }
    if (tag === 'PRE') { lines.push('```\n' + (el.textContent ?? '') + '\n```\n'); return; }
    if (tag === 'LI') { lines.push(`- ${inline(el).trim()}`); return; }
    if (tag === 'TABLE') {
      const rows: string[][] = [];
      el.querySelectorAll('tr').forEach((tr) => {
        const cells = [...tr.querySelectorAll(':scope > th, :scope > td')].map((c) =>
          inline(c).trim().replace(/\|/g, '\\|').replace(/\s+/g, ' '),
        );
        if (cells.length) rows.push(cells);
      });
      if (rows.length) {
        const cols = Math.max(...rows.map((r) => r.length));
        const rowLine = (r: string[]) => `| ${[...r, ...Array(cols - r.length).fill('')].join(' | ')} |`;
        lines.push(
          [rowLine(rows[0]), `| ${Array(cols).fill('---').join(' | ')} |`, ...rows.slice(1).map(rowLine)].join('\n') + '\n',
        );
      }
      return;
    }
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NAV' || tag === 'HEADER' || tag === 'FOOTER') return;
    for (const child of [...el.childNodes]) walk(child);
  };
  walk(root);
  return { title, markdown: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() };
}
