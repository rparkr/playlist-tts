/**
 * Markdown → spoken segments.
 *
 * The viewer displays the original Markdown; TTS consumes `segments`, where
 * each segment is a short spoken unit (roughly ≤50 words) tied to a Markdown
 * block + heading section. Spoken text drops markup (hashtags, emphasis,
 * link URLs, …) and, for code blocks, keeps only comments/docstrings.
 */
import type { Segment } from './types';

export const MAX_SEGMENT_WORDS = 50;

export type BlockType = 'code' | 'heading' | 'paragraph' | 'list' | 'quote' | 'table' | 'hr' | 'html';

export interface Block {
  raw: string;
  type: BlockType;
  /** Heading level 1-6, when type is heading. */
  level?: number;
}

const FENCE_RE = /^\s*(```|~~~)/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const HR_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const LIST_RE = /^\s*([-*+]|\d+[.)])\s+/;
const QUOTE_RE = /^\s*>\s?/;
const TABLE_RE = /^\s*\|.*\|\s*$/;

export function splitBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  const isBlank = (l: string) => l.trim() === '';

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }

    const fence = line.match(FENCE_RE);
    if (fence) {
      const marker = fence[1];
      const buf = [line];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(marker)) { buf.push(lines[i]); i++; }
      if (i < lines.length) { buf.push(lines[i]); i++; }
      blocks.push({ raw: buf.join('\n'), type: 'code' });
      continue;
    }

    const heading = line.match(HEADING_RE);
    if (heading) {
      blocks.push({ raw: line, type: 'heading', level: heading[1].length });
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ raw: line, type: 'hr' });
      i++;
      continue;
    }

    if (TABLE_RE.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && TABLE_RE.test(lines[i])) { buf.push(lines[i]); i++; }
      blocks.push({ raw: buf.join('\n'), type: 'table' });
      continue;
    }

    if (LIST_RE.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && !isBlank(lines[i]) && (LIST_RE.test(lines[i]) || /^\s{2,}\S/.test(lines[i]))) {
        buf.push(lines[i]); i++;
      }
      blocks.push({ raw: buf.join('\n'), type: 'list' });
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) { buf.push(lines[i].replace(QUOTE_RE, '')); i++; }
      blocks.push({ raw: buf.join('\n'), type: 'quote' });
      continue;
    }

    if (line.trimStart().startsWith('<')) {
      const buf: string[] = [];
      while (i < lines.length && !isBlank(lines[i])) { buf.push(lines[i]); i++; }
      blocks.push({ raw: buf.join('\n'), type: 'html' });
      continue;
    }

    const buf: string[] = [];
    while (
      i < lines.length && !isBlank(lines[i]) &&
      !FENCE_RE.test(lines[i]) && !HEADING_RE.test(lines[i]) && !HR_RE.test(lines[i]) &&
      !LIST_RE.test(lines[i]) && !QUOTE_RE.test(lines[i]) && !TABLE_RE.test(lines[i]) &&
      !lines[i].trimStart().startsWith('<')
    ) { buf.push(lines[i]); i++; }
    blocks.push({ raw: buf.join('\n'), type: 'paragraph' });
  }
  return blocks;
}

/** Strip inline Markdown/HTML down to the words a listener should hear. */
export function plainInline(md: string): string {
  let s = md;
  s = s.replace(/<((?:https?:|mailto:)[^>\s]+)>/g, ' '); // autolinks: drop URL
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1'); // images: alt text
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'); // links: text only, no URL
  s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1'); // reference links
  s = s.replace(/\[\^[^\]]+\]/g, ' '); // footnote refs
  s = s.replace(/`([^`]+)`/g, '$1'); // inline code: read contents
  s = s.replace(/<[^>]+>/g, ' '); // HTML tags
  s = s.replace(/(\*\*|__)([\s\S]+?)\1/g, '$2');
  s = s.replace(/~~([\s\S]+?)~~/g, '$1');
  s = s.replace(/(^|[\s("'])(\*|_)([^*_]+?)\2(?=[\s).,!?:;"']|$)/g, '$1$3');
  s = s.replace(/\\([\\`*{}\[\]()#+\-.!|>])/g, '$1');
  return s.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, ' ').trim();
}

function splitIntoSentencesRaw(text: string): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = [];
  const push = (start: number, end: number) => {
    const raw = text.slice(start, end);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const lead = raw.length - raw.trimStart().length;
    out.push({ start: start + lead, end: start + lead + trimmed.length, text: trimmed });
  };

  const SegmenterCtor = (Intl as unknown as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (typeof SegmenterCtor === 'function') {
    const segmenter = new SegmenterCtor('en', { granularity: 'sentence' });
    for (const seg of segmenter.segment(text)) push(seg.index, seg.index + seg.segment.length);
    return mergeAbbreviations(out, text);
  }
  const re = /[^.!?]+(?:[.!?]+["')\]]*)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) push(m.index, m.index + m[0].length);
  return out;
}

const ABBREV_RE = /(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|Fig|Eq|Sec|No|Vol|pp|al|inc|corp|U\.S|U\.K|U\.S\.A|e\.g|i\.e|a\.m|p\.m|A\.M|P\.M)\.$/;

/** Re-join fragments split after abbreviations/initials ("Dr." + "Smith …"). */
function mergeAbbreviations(
  parts: { start: number; end: number; text: string }[],
  text: string,
): { start: number; end: number; text: string }[] {
  const out: typeof parts = [];
  for (const part of parts) {
    const prev = out[out.length - 1];
    if (prev && (ABBREV_RE.test(prev.text) || /^[A-Z]\.$/.test(prev.text))) {
      prev.end = part.end;
      prev.text = text.slice(prev.start, prev.end);
    } else {
      out.push({ ...part });
    }
  }
  return out;
}

function splitLongWithOffsets(
  text: string, start: number, end: number, out: { start: number; end: number; text: string }[],
): void {
  const slice = text.slice(start, end);
  const words = slice.split(/\s+/).filter(Boolean);
  if (words.length <= MAX_SEGMENT_WORDS) { out.push({ start, end, text: slice }); return; }
  // Pack clauses (split at , ; : —) into ≤MAX_SEGMENT_WORDS chunks.
  const clauses: { start: number; end: number; text: string }[] = [];
  const clauseRe = /[^,;:—]+(?:[,;:—]+|—)?/g;
  let m: RegExpExecArray | null;
  while ((m = clauseRe.exec(slice)) !== null) {
    if (!m[0].trim()) continue;
    clauses.push({ start: start + m.index, end: start + m.index + m[0].length, text: m[0] });
  }
  let chunkStart: number | null = null;
  let chunkEnd = start;
  let chunkWords = 0;
  const flush = () => {
    if (chunkStart !== null) out.push({ start: chunkStart, end: chunkEnd, text: text.slice(chunkStart, chunkEnd).trim() });
    chunkStart = null; chunkWords = 0;
  };
  for (const c of clauses) {
    const w = c.text.split(/\s+/).filter(Boolean).length;
    if (w > MAX_SEGMENT_WORDS) {
      flush();
      // Hard-split an over-long clause at word boundaries.
      const toks = [...c.text.matchAll(/\S+/g)];
      for (let k = 0; k < toks.length; k += MAX_SEGMENT_WORDS) {
        const piece = toks.slice(k, k + MAX_SEGMENT_WORDS);
        const s = c.start + (piece[0].index ?? 0);
        const e = c.start + ((piece[piece.length - 1].index ?? 0) + piece[piece.length - 1][0].length);
        out.push({ start: s, end: e, text: text.slice(s, e) });
      }
      continue;
    }
    if (chunkStart === null) { chunkStart = c.start; }
    else if (chunkWords + w > MAX_SEGMENT_WORDS) { flush(); chunkStart = c.start; }
    chunkWords += w;
    chunkEnd = c.end;
  }
  flush();
}

/** Split text into sentence-level units of roughly ≤50 words, with offsets. */
export function splitUnitsWithOffsets(text: string): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = [];
  for (const s of splitIntoSentencesRaw(text)) splitLongWithOffsets(text, s.start, s.end, out);
  return out.filter((u) => u.text.trim().length > 0);
}

export function splitUnits(text: string): string[] {
  return splitUnitsWithOffsets(text).map((u) => u.text.trim()).filter(Boolean);
}

/**
 * Extract the speakable parts of a code block: line/block comments and
 * Python-style docstrings. Code syntax itself is never spoken.
 */
export function extractCodeSpeech(code: string): string {
  const lines = code.split('\n');
  const spoken: string[] = [];
  let blockComment: '/*' | "'''" | '"""' | null = null;

  const stripMarkers = (l: string) => l.replace(/^\s*\*?\s?/, '').trim();

  for (const rawLine of lines) {
    let line = rawLine;
    if (blockComment) {
      const end = blockComment === '/*' ? '*/' : blockComment;
      const idx = line.indexOf(end);
      const text = stripMarkers(idx === -1 ? line : line.slice(0, idx));
      if (text) spoken.push(text);
      if (idx !== -1) blockComment = null;
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.startsWith("'''") || trimmed.startsWith('"""')) {
      const marker = trimmed.slice(0, 3) as "'''" | '"""';
      const rest = trimmed.slice(3);
      const idx = rest.indexOf(marker);
      const text = (idx === -1 ? rest : rest.slice(0, idx)).trim();
      if (text) spoken.push(text);
      if (idx === -1) blockComment = marker;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      const rest = trimmed.slice(2);
      const idx = rest.indexOf('*/');
      const text = stripMarkers(idx === -1 ? rest : rest.slice(0, idx));
      if (text) spoken.push(text);
      if (idx === -1) blockComment = '/*';
      continue;
    }
    const comment = line.match(/^\s*(?:\/\/|--|%|;)(.*)$/) ?? line.match(/^\s*#(?!!)(.*)$/);
    if (comment) {
      const text = comment[1].trim();
      if (text) spoken.push(text);
    }
  }
  return spoken.join(' ');
}

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => plainInline(c.trim()));
}

function listItemTexts(raw: string): string[] {
  const items: string[] = [];
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (m) items.push(m[1]);
    else if (items.length && line.trim()) items[items.length - 1] += ' ' + line.trim();
  }
  return items;
}

/** Build the spoken segment list for a document. */
export function segmentize(markdown: string, itemId: string): Segment[] {
  const blocks = splitBlocks(markdown);
  const segments: Segment[] = [];
  let sectionIndex = 0;
  let sectionTitle = '';

  const add = (blockIndex: number, kind: Segment['kind'], text: string) => {
    for (const spoken of splitUnits(text)) {
      segments.push({
        itemId, index: segments.length, blockIndex, sectionIndex, sectionTitle, spoken, kind,
      });
    }
  };

  blocks.forEach((block, blockIndex) => {
    switch (block.type) {
      case 'hr':
        break;
      case 'code': {
        const body = block.raw.split('\n').slice(1, -1).join('\n');
        add(blockIndex, 'code-comment', extractCodeSpeech(body));
        break;
      }
      case 'heading': {
        const text = plainInline(block.raw.replace(HEADING_RE, '$2'));
        sectionIndex += 1;
        sectionTitle = text;
        add(blockIndex, 'heading', text);
        break;
      }
      case 'table': {
        const rows = block.raw.split('\n')
          .filter((l) => !/^\s*\|[\s:|-]+\|\s*$/.test(l))
          .map(tableCells)
          .filter((r) => r.some((c) => c.length > 0));
        for (const row of rows) add(blockIndex, 'table', row.join(', '));
        break;
      }
      case 'list':
        for (const item of listItemTexts(block.raw)) add(blockIndex, 'list', plainInline(item));
        break;
      case 'quote': {
        const text = plainInline(block.raw.replace(/\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/gi, '$1:'));
        add(blockIndex, 'quote', text);
        break;
      }
      case 'html':
        add(blockIndex, 'text', plainInline(block.raw));
        break;
      default:
        add(blockIndex, 'text', plainInline(block.raw));
    }
  });
  return segments;
}

/** Title from first heading, else first meaningful line, else fallback. */
export function titleFromMarkdown(markdown: string, fallback: string): string {
  for (const block of splitBlocks(markdown)) {
    if (block.type === 'heading') {
      const t = plainInline(block.raw.replace(HEADING_RE, '$2'));
      if (t) return truncate(t, 120);
    }
  }
  for (const line of markdown.split('\n')) {
    const t = plainInline(line);
    if (t) return truncate(t, 80);
  }
  return fallback;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
}

export function charCount(segments: Segment[]): number {
  return segments.reduce((n, s) => n + s.spoken.length, 0);
}
