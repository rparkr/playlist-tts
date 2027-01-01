/**
 * Client for the optional FastAPI companion server.
 *
 * The server URL (and optional token) come from Settings; with no server
 * configured these helpers throw a clear, actionable error. The server
 * exists to dodge CORS (fetching/proxying), extract article Markdown,
 * fetch YouTube transcripts, and batch-generate audio with server `ptts`.
 */
import { formatLiteParseProgress, type LiteParseProgress } from './liteparseCore';
import { settings } from './settings.svelte';
import type { AudioManifestEntry, BatchGenerationProgress } from './types';

function baseUrl(): string {
  const u = settings.serverUrl.trim().replace(/\/+$/, '');
  if (!u) throw new Error('No server configured. Add your FastAPI server URL in Settings.');
  return u;
}

function headers(extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { ...extra };
  if (settings.serverToken.trim()) h['X-PTTS-Token'] = settings.serverToken.trim();
  return h;
}

async function errorDetail(res: Response): Promise<string> {
  try {
    const data = await res.clone().json();
    if (typeof data?.detail === 'string') return data.detail;
    if (Array.isArray(data?.detail)) return data.detail.map((d: { msg?: string }) => d.msg ?? '').join('; ');
  } catch { /* not JSON */ }
  return `Server error ${res.status} ${res.statusText}`;
}

export interface ServerVoice {
  name: string;
  language?: string | null;
  description?: string | null;
  gender?: string | null;
}

export interface ServerVoices {
  voices: ServerVoice[];
  batchTts: boolean;
}

/** List the voices the configured server's `ptts` batch TTS can speak with. */
export async function fetchServerVoices(): Promise<ServerVoices> {
  const res = await fetch(`${baseUrl()}/voices`, { headers: headers() });
  if (!res.ok) throw new Error(await errorDetail(res));
  const data = (await res.json()) as { voices?: ServerVoice[]; batchTts?: boolean };
  return {
    voices: (data.voices ?? []).filter((v) => v?.name),
    batchTts: data.batchTts ?? false,
  };
}

export async function testConnection(): Promise<{ status: string; batchTts: boolean; pdfParsing?: boolean }> {
  const res = await fetch(`${baseUrl()}/health`, { headers: headers() });
  if (!res.ok) throw new Error(await errorDetail(res));
  return (await res.json()) as { status: string; batchTts: boolean };
}

export interface FetchedArticle {
  kind: 'article';
  title: string;
  markdown: string;
  sourceUrl: string;
  /** Focus mode the server actually applied (focused extraction can fall back to full page). */
  articleFocusApplied?: boolean;
  /** Extraction mode the server actually applied: readability, light cleanup, or full page. */
  articleMode?: 'focused' | 'light' | 'full';
}

/** Fetch an article via the server; without article focus the server applies its guarded light cleanup instead of readability. */
export async function fetchArticle(
  url: string,
  opts: { articleFocus?: boolean } = {},
): Promise<FetchedArticle> {
  const res = await fetch(`${baseUrl()}/fetch`, {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ url, articleFocus: opts.articleFocus ?? true }),
  });
  if (!res.ok) throw new Error(await errorDetail(res));
  const data = (await res.json()) as Omit<FetchedArticle, 'kind'> & { kind: string };
  if (data.kind === 'pdf') throw new Error('Expected an article but the URL points to a PDF.');
  return data as FetchedArticle;
}

export async function fetchYoutube(url: string): Promise<FetchedArticle> {
  const res = await fetch(`${baseUrl()}/youtube`, {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ url }),
  });
  if (!res.ok) throw new Error(await errorDetail(res));
  return (await res.json()) as FetchedArticle;
}

/** Fetch remote PDF bytes through the server (CORS-safe), for client-side LiteParse. */
export async function fetchPdfBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(`${baseUrl()}/fetch-pdf?url=${encodeURIComponent(url)}`, {
    headers: headers(),
  });
  if (!res.ok) throw new Error(await errorDetail(res));
  return new Uint8Array(await res.arrayBuffer());
}

type ParseStreamEvent =
  | { type: 'progress'; progress: LiteParseProgress }
  | { type: 'done'; markdown: string }
  | { type: 'error'; detail: string };

/** Read a streamed NDJSON parse response, formatting progress events like on-device parsing. */
async function streamMarkdownFromParse(
  res: Response,
  onProgress?: (msg: string) => void,
): Promise<string> {
  if (!res.ok) throw new Error(await errorDetail(res));
  const reader = res.body?.getReader();
  if (!reader) throw new Error('Server parse response had no readable body.');
  const decoder = new TextDecoder();
  const result: { markdown?: string } = {};
  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: ParseStreamEvent;
    try {
      event = JSON.parse(trimmed) as ParseStreamEvent;
    } catch {
      throw new Error('Server sent an unreadable progress update.');
    }
    if (event.type === 'progress') onProgress?.(formatLiteParseProgress(event.progress));
    else if (event.type === 'done') result.markdown = event.markdown;
    else if (event.type === 'error') throw new Error(event.detail || 'Server PDF parsing failed.');
  };
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        handleLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  }
  if (!result.markdown?.trim()) throw new Error('Server returned no Markdown for this document.');
  return result.markdown;
}

/** Parse PDF/image bytes with the server's native LiteParse (all-core OCR), streaming progress. */
export async function parsePdfViaServer(
  bytes: Uint8Array,
  onProgress?: (msg: string) => void,
): Promise<string> {
  const res = await fetch(`${baseUrl()}/parse-pdf`, {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/octet-stream' }),
    body: bytes.slice().buffer as ArrayBuffer,
  });
  return streamMarkdownFromParse(res, onProgress);
}

/** Parse a remote PDF with the server's LiteParse (fetches the URL server-side too), streaming progress. */
export async function parsePdfUrlViaServer(
  url: string,
  onProgress?: (msg: string) => void,
): Promise<string> {
  const res = await fetch(`${baseUrl()}/parse-pdf`, {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ url }),
  });
  return streamMarkdownFromParse(res, onProgress);
}

export interface ServerBatchResult {
  blob: Blob;
  format: string;
  manifest: AudioManifestEntry[];
}

/** Build timing-manifest entries from per-segment durations returned by the server. */
function manifestFromDurations(durationsSec: number[]): AudioManifestEntry[] {
  const manifest: AudioManifestEntry[] = [];
  let acc = 0;
  for (const durationSec of durationsSec) {
    manifest.push({ segmentIndex: manifest.length, startSec: acc, durationSec });
    acc += durationSec;
  }
  return manifest;
}

type BatchStreamEvent =
  | { type: 'progress'; done: number; total: number; charsDone: number }
  | { type: 'done'; format: string; durationsSec: number[] }
  | { type: 'error'; detail: string };

/**
 * Batch-generate via `/tts/batch-stream`: NDJSON progress lines so the caller
 * can show live progress (and an ETA), a done line with the manifest data,
 * then the raw audio bytes to the end of the body. Falls back to the
 * unstreamed `/tts/batch` endpoint when the server predates streaming (404);
 * in that case `onProgress` is never called.
 */
async function generateBatchServerStreamed(
  texts: string[],
  opts: { lang: string; voice?: string; signal?: AbortSignal; onProgress?: (p: BatchGenerationProgress) => void },
): Promise<ServerBatchResult> {
  const res = await fetch(`${baseUrl()}/tts/batch-stream`, {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ segments: texts, lang: opts.lang, voice: opts.voice || undefined }),
    signal: opts.signal,
  });
  if (res.status === 404) return generateBatchServerUnstreamed(texts, opts);
  if (!res.ok) throw new Error(await errorDetail(res));
  const reader = res.body?.getReader();
  if (!reader) throw new Error('Server batch response had no readable body.');
  const decoder = new TextDecoder();
  const totalChars = texts.reduce((n, t) => n + t.length, 0);
  const audioParts: Uint8Array[] = [];
  let pending = new Uint8Array(0);
  let done: { format: string; durationsSec: number[] } | null = null;
  try {
    for (;;) {
      const { done: eof, value } = await reader.read();
      if (eof) break;
      if (done) {
        audioParts.push(value);
        continue;
      }
      const merged = new Uint8Array(pending.length + value.length);
      merged.set(pending);
      merged.set(value, pending.length);
      pending = merged;
      // Consume whole NDJSON lines; anything after the done line's newline is audio.
      let nl = pending.indexOf(0x0a);
      while (nl >= 0 && !done) {
        const line = decoder.decode(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
        let event: BatchStreamEvent;
        try {
          event = JSON.parse(line) as BatchStreamEvent;
        } catch {
          throw new Error('Server sent an unreadable progress update.');
        }
        if (event.type === 'progress') {
          opts.onProgress?.({ done: event.done, total: event.total, charsDone: event.charsDone, totalChars });
        } else if (event.type === 'done') {
          done = { format: event.format, durationsSec: event.durationsSec ?? [] };
        } else if (event.type === 'error') {
          throw new Error(event.detail || 'Server batch synthesis failed.');
        }
        nl = pending.indexOf(0x0a);
      }
      if (done && pending.length) {
        audioParts.push(pending);
        pending = new Uint8Array(0);
      }
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  }
  if (!done) throw new Error('Server batch response ended before synthesis finished.');
  const format = done.format || 'wav';
  const blob = new Blob(audioParts as BlobPart[], { type: format === 'webm' ? 'audio/webm' : 'audio/wav' });
  return { blob, format, manifest: manifestFromDurations(done.durationsSec) };
}

/** Batch-generate via the original `/tts/batch` endpoint (single response, no progress). */
async function generateBatchServerUnstreamed(
  texts: string[],
  opts: { lang: string; voice?: string; signal?: AbortSignal },
): Promise<ServerBatchResult> {
  const res = await fetch(`${baseUrl()}/tts/batch`, {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ segments: texts, lang: opts.lang, voice: opts.voice || undefined }),
    signal: opts.signal,
  });
  if (!res.ok) throw new Error(await errorDetail(res));
  const blob = await res.blob();
  let manifest: AudioManifestEntry[] = [];
  let format = blob.type.includes('webm') ? 'webm' : 'wav';
  const header = res.headers.get('X-Manifest');
  if (header) {
    try {
      const parsed = JSON.parse(decodeURIComponent(header)) as {
        format?: string;
        durationsSec?: number[];
      };
      format = parsed.format ?? format;
      manifest = manifestFromDurations(parsed.durationsSec ?? []);
    } catch { /* fall through: manifest rebuilt by caller from durations */ }
  }
  return { blob, format, manifest };
}

/** Batch-generate one item's audio server-side (WebM/Opus when ffmpeg exists, else WAV). */
export async function generateBatchServer(
  texts: string[],
  opts: { lang: string; voice?: string; signal?: AbortSignal; onProgress?: (p: BatchGenerationProgress) => void },
): Promise<ServerBatchResult> {
  return generateBatchServerStreamed(texts, opts);
}

/** True when the user has configured a server URL. */
export function hasServer(): boolean {
  return settings.serverUrl.trim().length > 0;
}
