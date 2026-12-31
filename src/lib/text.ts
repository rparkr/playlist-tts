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
const TABLE_SEP_CELL_RE = /^\s*:?-{1,}:?\s*$/;

/** Split a Markdown table row on unescaped pipes, allowing omitted outer pipes. */
function splitPipeRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '|' && t[i - 1] !== '\\') {
      cells.push(cur);
      cur = '';
    } else {
      cur += t[i];
    }
  }
  cells.push(cur);
  return cells;
}

/** True for a GFM separator row like `|---|---|` or `--- | :---:`. */
function isTableSeparator(line: string): boolean {
  if (!line.includes('|')) return false;
  const cells = splitPipeRow(line);
  return cells.length > 0 && cells.every((c) => TABLE_SEP_CELL_RE.test(c));
}

/** True when line `i` starts a table: a pipe-bearing header row followed by a separator row. */
function isTableStart(lines: string[], i: number): boolean {
  if (LIST_RE.test(lines[i]) || QUOTE_RE.test(lines[i])) return false;
  return lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]);
}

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

    if (TABLE_RE.test(line) || isTableStart(lines, i)) {
      const buf: string[] = [];
      while (
        i < lines.length && !isBlank(lines[i]) &&
        (TABLE_RE.test(lines[i]) || lines[i].includes('|')) &&
        !HEADING_RE.test(lines[i]) && !FENCE_RE.test(lines[i])
      ) { buf.push(lines[i]); i++; }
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
      !isTableStart(lines, i) &&
      !lines[i].trimStart().startsWith('<')
    ) { buf.push(lines[i]); i++; }
    blocks.push({ raw: buf.join('\n'), type: 'paragraph' });
  }
  return blocks;
}

export interface MathSpan {
  start: number;
  end: number;
  tex: string;
  display: boolean;
}

/**
 * Find LaTeX math spans (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`) in Markdown source,
 * skipping inline code spans and escaped dollars. Inline `$…$` requires the
 * closing dollar to be unspaced and not followed by a digit, so currency
 * like "$5 and $10" is not mistaken for math.
 */
export function findMathSpans(src: string): MathSpan[] {
  const out: MathSpan[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '<') {
      // Skip HTML tags so `$…$` inside attributes is never treated as math.
      const tag = /^<\/?[A-Za-z][^>\n]*>/.exec(src.slice(i));
      i += tag ? tag[0].length : 1;
      continue;
    }
    if (ch === ']' && src[i + 1] === '(') {
      // Skip link/image destinations so `$…$` in a URL is never treated as math.
      const close = src.indexOf(')', i + 2);
      i = close === -1 ? i + 1 : close + 1;
      continue;
    }
    if (ch === '`') {
      let j = i;
      while (j < n && src[j] === '`') j++;
      const ticks = src.slice(i, j);
      const close = src.indexOf(ticks, j);
      i = close === -1 ? j : close + ticks.length;
      continue;
    }
    if (ch === '\\' && (src[i + 1] === '(' || src[i + 1] === '[')) {
      const display = src[i + 1] === '[';
      const closer = display ? '\\]' : '\\)';
      const close = src.indexOf(closer, i + 2);
      if (close !== -1) {
        out.push({ start: i, end: close + 2, tex: src.slice(i + 2, close), display });
        i = close + 2;
      } else {
        i += 2;
      }
      continue;
    }
    if (ch === '$' && src[i - 1] !== '\\') {
      if (src[i + 1] === '$') {
        const close = src.indexOf('$$', i + 2);
        if (close !== -1) {
          out.push({ start: i, end: close + 2, tex: src.slice(i + 2, close), display: true });
          i = close + 2;
        } else {
          i += 2;
        }
        continue;
      }
      if (i + 1 < n && !/\s/.test(src[i + 1])) {
        let j = i + 1;
        let found = -1;
        while (j < n) {
          const c = src.indexOf('$', j);
          if (c === -1) break;
          if (src[c - 1] === '\\' || /\s/.test(src[c - 1]) || /\d/.test(src[c + 1] ?? '')) {
            j = c + 1;
            continue;
          }
          found = c;
          break;
        }
        if (found !== -1) {
          const tex = src.slice(i + 1, found);
          if (tex.trim() && !tex.includes('\n\n')) {
            out.push({ start: i, end: found + 1, tex, display: false });
            i = found + 1;
            continue;
          }
        }
      }
    }
    i++;
  }
  return out;
}

const TEX_WORDS: Record<string, string> = {
  alpha: 'alpha', beta: 'beta', gamma: 'gamma', delta: 'delta', epsilon: 'epsilon',
  varepsilon: 'epsilon', zeta: 'zeta', eta: 'eta', theta: 'theta', vartheta: 'theta',
  iota: 'iota', kappa: 'kappa', lambda: 'lambda', mu: 'mu', nu: 'nu', xi: 'xi', pi: 'pi',
  rho: 'rho', sigma: 'sigma', varsigma: 'sigma', tau: 'tau', upsilon: 'upsilon', phi: 'phi',
  varphi: 'phi', chi: 'chi', psi: 'psi', omega: 'omega',
  Gamma: 'Gamma', Delta: 'Delta', Theta: 'Theta', Lambda: 'Lambda', Xi: 'Xi', Pi: 'Pi',
  Sigma: 'Sigma', Upsilon: 'Upsilon', Phi: 'Phi', Psi: 'Psi', Omega: 'Omega',
  infty: 'infinity', sum: 'sum', prod: 'product', int: 'integral', oint: 'integral',
  iint: 'double integral', iiint: 'triple integral', lim: 'limit',
  limsup: 'limit superior', liminf: 'limit inferior', partial: 'partial', nabla: 'del',
  forall: 'for all', exists: 'there exists', nexists: 'there does not exist',
  neg: 'not', land: 'and', wedge: 'and', lor: 'or', vee: 'or', in: 'in', notin: 'not in',
  ni: 'contains', le: 'less than or equal to', leq: 'less than or equal to',
  ge: 'greater than or equal to', geq: 'greater than or equal to',
  ne: 'not equal to', neq: 'not equal to', approx: 'approximately equal to',
  sim: 'approximately', simeq: 'approximately equal to', equiv: 'equivalent to',
  cong: 'congruent to', propto: 'proportional to', perp: 'perpendicular to',
  parallel: 'parallel to', mid: 'divides', nmid: 'does not divide',
  pm: 'plus or minus', mp: 'minus or plus', cdot: 'times', times: 'times', div: 'divided by',
  ast: 'times', star: 'star', circ: 'composed with', oplus: 'circled plus',
  to: 'to', rightarrow: 'to', Rightarrow: 'implies', leftarrow: 'from',
  Leftarrow: 'is implied by', leftrightarrow: 'if and only if',
  Leftrightarrow: 'if and only if', iff: 'if and only if', implies: 'implies',
  sin: 'sine', cos: 'cosine', tan: 'tangent', cot: 'cotangent', sec: 'secant',
  csc: 'cosecant', sinh: 'hyperbolic sine', cosh: 'hyperbolic cosine',
  tanh: 'hyperbolic tangent', arcsin: 'arc sine', arccos: 'arc cosine', arctan: 'arc tangent',
  log: 'log', ln: 'natural log', lg: 'log', exp: 'exponential', max: 'maximum',
  min: 'minimum', sup: 'supremum', inf: 'infimum', det: 'determinant', dim: 'dimension',
  ker: 'kernel', hom: 'homomorphism', arg: 'argument', deg: 'degree',
  gcd: 'greatest common divisor', lcm: 'least common multiple', Pr: 'probability',
  mod: 'modulo', pmod: 'modulo', bmod: 'modulo', choose: 'choose',
  Re: 'real part', Im: 'imaginary part', ell: 'l', hbar: 'h-bar', aleph: 'aleph',
  emptyset: 'empty set', varnothing: 'empty set', top: 'top', bot: 'bottom',
  angle: 'angle', triangle: 'triangle', square: 'square', Box: 'square',
  Diamond: 'diamond', lozenge: 'diamond', sharp: 'sharp', flat: 'flat', natural: 'natural',
  clubs: 'clubs', hearts: 'hearts', spades: 'spades', diamonds: 'diamonds',
  dagger: 'dagger', ddagger: 'double dagger', prime: 'prime', percent: 'percent',
  dollar: 'dollar', pound: 'pound', euro: 'euro', yen: 'yen',
};
const TEX_TEXT_CMDS = new Set([
  'text', 'textbf', 'textit', 'textnormal', 'textrm', 'textsf', 'texttt', 'operatorname',
  'mathrm', 'mathbf', 'mathit', 'mathbb', 'mathcal', 'mathfrak', 'mathsf', 'mathtt', 'boldsymbol',
]);
const TEX_POSTFIX_CMDS: Record<string, string> = {
  overline: 'bar', bar: 'bar', hat: 'hat', widehat: 'hat', tilde: 'tilde', widetilde: 'tilde',
  vec: 'vector', dot: 'dot', ddot: 'double dot', underline: 'underlined', boxed: '',
};
const TEX_DROP_CMDS = new Set([
  'left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'biggl', 'biggr',
  'Biggl', 'Biggr', 'bigm', 'Bigm', 'middle', 'displaystyle', 'textstyle', 'scriptstyle',
  'scriptscriptstyle', 'limits', 'nolimits', 'quad', 'qquad', 'enspace', 'thinspace',
  'medspace', 'thickspace', 'displaystyle', 'vphantom', 'hphantom', 'phantom', 'mathstrut',
  'color', 'textcolor', 'limits',
]);
const TEX_DROP_ARG_CMDS = new Set(['hspace', 'vspace', 'color', 'begin', 'end']);
const TEX_FUNCTION_WORDS = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'sinh', 'cosh', 'tanh', 'log', 'ln', 'lg',
  'exp', 'lim', 'max', 'min', 'sup', 'inf', 'det', 'dim', 'ker', 'arg', 'deg', 'gcd', 'mod',
]);

/**
 * Convert a LaTeX math fragment to speakable English: fractions read as
 * "a over b", powers/subscripts are spelled out, Greek letters and common
 * operators get their spoken names, and multi-letter variables are read
 * letter by letter ("mc" → "m c"). Unknown commands fall back to their name.
 */
export function verbalizeMath(tex: string): string {
  let i = 0;
  const n = tex.length;

  const skipWs = () => { while (i < n && /\s/.test(tex[i])) i++; };
  const parseCommand = (): string => {
    // tex[i] is '\'; consume it and the command name (letters, or one symbol char).
    i++;
    if (i < n && /[a-zA-Z]/.test(tex[i])) {
      const start = i;
      while (i < n && /[a-zA-Z]/.test(tex[i])) i++;
      return tex.slice(start, i);
    }
    const ch = tex[i] ?? '';
    i += ch ? 1 : 0;
    return ch;
  };
  const readGroupRaw = (): string => {
    // tex[skipWs]; at '{' (balanced) or a single token; return raw inner text.
    skipWs();
    if (tex[i] === '{') {
      i++;
      let depth = 1;
      const start = i;
      while (i < n) {
        if (tex[i] === '{' && tex[i - 1] !== '\\') depth++;
        else if (tex[i] === '}' && tex[i - 1] !== '\\') {
          depth--;
          if (depth === 0) break;
        }
        i++;
      }
      const inner = tex.slice(start, i);
      if (tex[i] === '}') i++;
      return inner;
    }
    if (tex[i] === '\\') {
      const start = i;
      parseCommand();
      return tex.slice(start, i);
    }
    if (i < n && /\d/.test(tex[i])) {
      const start = i;
      while (i < n && /[\d.]/.test(tex[i])) i++;
      return tex.slice(start, i);
    }
    const ch = tex[i] ?? '';
    i += ch ? 1 : 0;
    return ch;
  };
  const readArgSpoken = (): string => verbalizeMath(readGroupRaw()).trim();

  const spoken: string[] = [];
  const emit = (s: string) => { if (s.trim()) spoken.push(s.trim()); };

  while (i < n) {
    skipWs();
    if (i >= n) break;
    const ch = tex[i];
    if (ch === '\\') {
      const name = parseCommand();
      if (name === '\\') { emit(','); continue; }
      if (name === '') continue;
      if (name === 'frac' || name === 'dfrac' || name === 'tfrac' || name === 'cfrac') {
        emit(`${readArgSpoken()} over ${readArgSpoken()}`);
      } else if (name === 'sqrt') {
        skipWs();
        let root = '';
        if (tex[i] === '[') {
          const close = tex.indexOf(']', i);
          root = close === -1 ? '' : tex.slice(i + 1, close);
          i = close === -1 ? n : close + 1;
        }
        const arg = readArgSpoken();
        emit(root.trim() ? `${verbalizeMath(root)} root of ${arg}` : `square root of ${arg}`);
      } else if (name === 'binom' || name === 'dbinom' || name === 'tbinom') {
        emit(`${readArgSpoken()} choose ${readArgSpoken()}`);
      } else if (TEX_TEXT_CMDS.has(name)) {
        emit(readGroupRaw().replace(/[{}]/g, ' ').replace(/\s+/g, ' ').trim());
      } else if (name in TEX_POSTFIX_CMDS) {
        const arg = readArgSpoken();
        const suffix = TEX_POSTFIX_CMDS[name];
        emit(suffix ? `${arg} ${suffix}` : arg);
      } else if (TEX_DROP_ARG_CMDS.has(name) || name === 'textcolor') {
        // \color{red}, \textcolor{red}{…}, \hspace{1em}, \begin{aligned}: drop the argument.
        readGroupRaw();
        emit(' ');
      } else if (TEX_DROP_CMDS.has(name)) {
        emit(' ');
      } else if (name in TEX_WORDS) {
        emit(TEX_WORDS[name]);
      } else if (name === '%') {
        emit('percent');
      } else if (name === '&') {
        emit('and');
      } else if (name === '$') {
        emit('dollar');
      } else if (name === ',' || name === ';' || name === ':' || name === '!' || name === ' ') {
        emit(' ');
      } else if (/[a-zA-Z]/.test(name)) {
        emit(name);
      }
      continue;
    }
    if (ch === '{') {
      emit(verbalizeMath(readGroupRaw()));
      continue;
    }
    if (ch === '^') {
      i++;
      const raw = readGroupRaw().trim();
      if (raw === '2') emit('squared');
      else if (raw === '3') emit('cubed');
      else emit(`to the power of ${verbalizeMath(raw)}`);
      continue;
    }
    if (ch === '_') {
      i++;
      emit(`subscript ${verbalizeMath(readGroupRaw())}`);
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      const start = i;
      while (i < n && /[a-zA-Z]/.test(tex[i])) i++;
      const run = tex.slice(start, i);
      emit(TEX_FUNCTION_WORDS.has(run.toLowerCase()) && run.length > 1 ? run : run.split('').join(' '));
      continue;
    }
    if (/\d/.test(ch)) {
      const start = i;
      while (i < n && /[\d.]/.test(tex[i])) i++;
      emit(tex.slice(start, i).replace(/\.+$/, ''));
      continue;
    }
    i++;
    switch (ch) {
      case '+': emit('plus'); break;
      case '-': emit('minus'); break;
      case '=': emit('equals'); break;
      case '<': emit('less than'); break;
      case '>': emit('greater than'); break;
      case '/': emit('over'); break;
      case '*': emit('times'); break;
      case '!':
        if (tex[i] === '=') { i++; emit('not equal to'); }
        else emit('factorial');
        break;
      case "'": emit('prime'); break;
      case '%': emit('percent'); break;
      case '&': emit(','); break;
      case ',': emit(','); break;
      case '(': case ')': case '[': case ']': case '|':
        emit(' ');
        break;
      default:
        break;
    }
  }
  return spoken.join(' ').replace(/\s+/g, ' ').replace(/\s+,/g, ',').replace(/,\s*$/, '').trim();
}

/** Strip inline Markdown/HTML down to the words a listener should hear. */
export function plainInline(md: string): string {
  let s = md;
  // LaTeX math first: verbalize so $…$ delimiters and commands are never spoken raw.
  const spans = findMathSpans(s);
  if (spans.length) {
    let out = '';
    let last = 0;
    for (const span of spans) {
      out += s.slice(last, span.start) + ' ' + verbalizeMath(span.tex) + ' ';
      last = span.end;
    }
    s = out + s.slice(last);
  }
  s = s.replace(/<((?:https?:|mailto:)[^>\s]+)>/g, ' '); // autolinks: drop URL
  s = s.replace(/<img\b[^>]*?\balt\s*=\s*"([^"]*)"[^>]*>/gi, ' $1 '); // HTML images: alt text
  s = s.replace(/<img\b[^>]*?\balt\s*=\s*'([^']*)'[^>]*>/gi, ' $1 ');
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
  return s
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .trim();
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

interface ParsedTable {
  /** Combined header label per column (nested header rows joined), '' when absent. */
  headers: string[];
  rows: string[][];
}

function combineTableHeaders(headerRows: string[][], cols: number): string[] {
  return Array.from({ length: cols }, (_, j) =>
    headerRows.map((r) => r[j] ?? '').filter(Boolean).join(' '),
  );
}

function isSeparatorCells(rawCells: string[]): boolean {
  return rawCells.length > 0 && rawCells.every((c) => TABLE_SEP_CELL_RE.test(c));
}

/** Parse a Markdown pipe-table block into combined headers + data rows. */
function parseMarkdownTable(raw: string): ParsedTable {
  const rows: string[][] = [];
  const separators: boolean[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const rawCells = splitPipeRow(line);
    separators.push(isSeparatorCells(rawCells));
    rows.push(rawCells.map((c) => plainInline(c.trim())));
  }
  const cols = rows.reduce((m, r) => Math.max(m, r.length), 0);
  let headerRows: string[][] = [];
  let dataStart = 0;
  const firstSep = separators.indexOf(true);
  if (firstSep === -1) {
    headerRows = rows.slice(0, 1);
    dataStart = 1;
  } else {
    headerRows = rows.slice(0, firstSep);
    dataStart = firstSep + 1;
    // Explicit nested headers: more header rows followed by another separator.
    while (dataStart < rows.length) {
      let p = -1;
      for (let k = dataStart + 1; k < rows.length; k++) {
        if (separators[k]) { p = k; break; }
      }
      if (p > dataStart && p + 1 < rows.length) {
        headerRows.push(...rows.slice(dataStart, p));
        dataStart = p + 1;
      } else {
        break;
      }
    }
  }
  const dataRows = rows
    .slice(dataStart)
    .filter((_, k) => !separators[dataStart + k]);
  return { headers: combineTableHeaders(headerRows, cols), rows: dataRows };
}

/** Parse an HTML `<table>` (e.g. pasted raw HTML) into combined headers + data rows. */
function parseHtmlTable(raw: string): ParsedTable | null {
  if (!/<table[\s>]/i.test(raw)) return null;
  const headerRows: string[][] = [];
  const dataRows: string[][] = [];
  for (const tr of raw.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells: string[] = [];
    let isHeader = false;
    for (const cell of tr[1].matchAll(/<(t[hd])\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
      const header = cell[1].toLowerCase() === 'th';
      isHeader ||= header;
      const colspan = Math.max(1, Number.parseInt(/colspan\s*=\s*"?(\d+)/i.exec(cell[2])?.[1] ?? '1', 10) || 1);
      const value = plainInline(cell[3].replace(/<br\s*\/?>/gi, ' '));
      cells.push(value);
      for (let k = 1; k < colspan; k++) cells.push(header ? value : '');
    }
    if (!cells.length) continue;
    (isHeader ? headerRows : dataRows).push(cells);
  }
  if (!headerRows.length && !dataRows.length) return null;
  if (!headerRows.length && dataRows.length > 1) headerRows.push(dataRows.shift() as string[]);
  const cols = [...headerRows, ...dataRows].reduce((m, r) => Math.max(m, r.length), 0);
  return { headers: combineTableHeaders(headerRows, cols), rows: dataRows };
}

function wordCount(s: string): number {
  return s.split(/\s+/).filter(Boolean).length;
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

  const push = (blockIndex: number, kind: Segment['kind'], spoken: string) => {
    segments.push({
      itemId, index: segments.length, blockIndex, sectionIndex, sectionTitle, spoken, kind,
    });
  };

  const add = (blockIndex: number, kind: Segment['kind'], text: string) => {
    for (const spoken of splitUnits(text)) push(blockIndex, kind, spoken);
  };

  /**
   * Speak a table row by row: "Row 1 of 7. Name: Alice. Age: 30." so a
   * listener always knows which row/column a value belongs to. Rows pack
   * header:value pairs into ≤MAX_SEGMENT_WORDS segments at cell boundaries.
   */
  const addTable = (blockIndex: number, table: ParsedTable) => {
    const dataRows = table.rows.filter((r) => r.some((c) => c.length > 0));
    if (dataRows.length === 0) {
      const headers = table.headers.filter(Boolean);
      if (headers.length) push(blockIndex, 'table', headers.join(', '));
      return;
    }
    dataRows.forEach((row, rowIdx) => {
      const pairs: { prefix: string | null; value: string; text: string }[] = [];
      const cols = Math.max(table.headers.length, row.length);
      for (let j = 0; j < cols; j++) {
        const value = row[j] ?? '';
        if (!value) continue;
        const header = table.headers[j] ?? '';
        const prefix = header ? header : j === 0 ? null : `Column ${j + 1}`;
        pairs.push({ prefix, value, text: prefix ? `${prefix}: ${value}` : value });
      }
      if (!pairs.length) return;
      const label = `Row ${rowIdx + 1} of ${dataRows.length}`;
      const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);
      let chunk: string[] = [label];
      let chunkWords = wordCount(label);
      const flush = () => {
        if (chunk.length > 1) push(blockIndex, 'table', chunk.map(sentence).join(' '));
        chunk = [label];
        chunkWords = wordCount(label);
      };
      for (const pair of pairs) {
        const pairWords = wordCount(pair.text);
        if (pairWords > MAX_SEGMENT_WORDS) {
          if (chunk.length > 1) flush();
          const words = pair.value.split(/\s+/).filter(Boolean);
          let wordIdx = 0;
          let pieceIdx = 0;
          while (wordIdx < words.length) {
            const head = pieceIdx === 0 && pair.prefix ? `${pair.prefix}: ` : '';
            const budget = Math.max(
              10,
              MAX_SEGMENT_WORDS - wordCount(label) - wordCount(head),
            );
            const piece = words.slice(wordIdx, wordIdx + budget).join(' ');
            push(blockIndex, 'table', sentence(`${label}. ${head}${piece}`));
            wordIdx += budget;
            pieceIdx++;
          }
          chunk = [label];
          chunkWords = wordCount(label);
          continue;
        }
        if (chunkWords + pairWords > MAX_SEGMENT_WORDS && chunk.length > 1) flush();
        chunk.push(pair.text);
        chunkWords += pairWords;
      }
      flush();
    });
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
        addTable(blockIndex, parseMarkdownTable(block.raw));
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
      case 'html': {
        const table = parseHtmlTable(block.raw);
        if (table) addTable(blockIndex, table);
        else add(blockIndex, 'text', plainInline(block.raw));
        break;
      }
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
