/** Shared data types for Playlist TTS. */

export type SourceType = 'url' | 'upload' | 'paste' | 'youtube' | 'pdf';

export interface Playlist {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface Item {
  id: string;
  playlistId: string;
  /** Fractional order within the playlist; reordering rewrites these. */
  order: number;
  title: string;
  sourceType: SourceType;
  sourceUrl?: string;
  /** URL articles only: true when fetched with readability focus, false for full-page fetch. Legacy items omit it and are treated as focused. */
  articleFocus?: boolean;
  filename?: string;
  markdown: string;
  createdAt: number;
}

export interface Segment {
  /** IndexedDB key: `${itemId}:${paddedIndex}` (set by the storage layer). */
  id?: string;
  itemId: string;
  index: number;
  /** Index of the Markdown block this segment came from (rendering anchor). */
  blockIndex: number;
  /** Heading section this segment belongs to (0 = before first heading). */
  sectionIndex: number;
  sectionTitle: string;
  /** Text actually sent to TTS: markup-free, code reduced to comments/docstrings. */
  spoken: string;
  kind: 'heading' | 'text' | 'code-comment' | 'list' | 'table' | 'quote';
}

/** Live progress from a batch-generation job, reported after each segment. */
export interface BatchGenerationProgress {
  /** Segments finished so far. */
  done: number;
  /** Total segments in the item. */
  total: number;
  /** Characters in the finished segments (generation time tracks spoken length). */
  charsDone: number;
  /** Total characters across all segments. */
  totalChars: number;
}

export interface AudioManifestEntry {
  segmentIndex: number;
  startSec: number;
  durationSec: number;
}

export interface AudioRecord {
  itemId: string;
  blob: Blob;
  format: string;
  engineKey: string;
  manifest: AudioManifestEntry[];
  createdAt: number;
}

/** Learned speaking-rate statistic, keyed by engine|voice|rate bucket. */
export interface TtsStat {
  key: string;
  /** Characters per second at rate 1.0 (observed values are rate-normalized). */
  charsPerSec: number;
  samples: number;
  /** Running-average real-time factor: audio seconds generated per wall-clock second of synthesis (1.0× = generation keeps pace with 1.0× playback). */
  rtf?: number;
  /** Number of RTF samples folded into `rtf`. */
  rtfSamples?: number;
}

export type EngineId = 'speech' | 'phonon' | 'batch';

export interface Settings {
  theme: 'dark' | 'light';
  engine: EngineId;
  /** Per-engine remembered voice selection. */
  voices: { speech: string; phonon: string; batch: string };
  phononLang: string;
  /** Per-engine remembered playback rate. */
  rates: Record<EngineId, number>;
  serverUrl: string;
  serverToken: string;
  /** Parse PDFs/images with the companion server instead of on-device (needs a server with the `pdf` extra). Off by default so parsing works offline. */
  serverPdfParsing: boolean;
}

export interface PlayerPersisted {
  playlistId: string;
  itemId: string;
  segmentIndex: number;
  updatedAt: number;
}

export function newId(prefix = ''): string {
  return prefix + crypto.randomUUID();
}
