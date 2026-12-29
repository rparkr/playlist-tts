/**
 * Client for the optional FastAPI companion server.
 *
 * The server URL (and optional token) come from Settings; with no server
 * configured these helpers throw a clear, actionable error. The server
 * exists to dodge CORS (fetching/proxying), extract article Markdown,
 * fetch YouTube transcripts, and batch-generate audio with server `ptts`.
 */
import { settings } from './settings.svelte';
import type { AudioManifestEntry } from './types';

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

export async function testConnection(): Promise<{ status: string; batchTts: boolean }> {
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
}

/** Fetch an article via the server, optionally with readability article focus. */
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

export interface ServerBatchResult {
  blob: Blob;
  format: string;
  manifest: AudioManifestEntry[];
}

/** Batch-generate one item's audio server-side (WebM/Opus when ffmpeg exists, else WAV). */
export async function generateBatchServer(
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
      manifest = (parsed.durationsSec ?? []).map((durationSec, i) => ({ segmentIndex: i, startSec: 0, durationSec }));
      let acc = 0;
      for (const m of manifest) { m.startSec = acc; acc += m.durationSec; }
    } catch { /* fall through: manifest rebuilt by caller from durations */ }
  }
  return { blob, format, manifest };
}

/** True when the user has configured a server URL. */
export function hasServer(): boolean {
  return settings.serverUrl.trim().length > 0;
}
