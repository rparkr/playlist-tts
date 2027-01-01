/**
 * Markdown rendering + sentence annotation.
 *
 * Rendering is block-aware: the document is split into the same blocks used
 * for segmentation, each rendered separately and wrapped in
 * `<div data-block="i">`. After insertion we walk each block's text nodes,
 * re-derive sentence ranges from the *rendered* text, and wrap each sentence
 * in `<span data-seg="segmentIndex">`. Playback highlighting and tap-to-start
 * both key off `data-seg`, so no fragile text matching is needed later.
 *
 * If rendered sentence counts drift from spoken segment counts (exotic
 * inline markup), annotation falls back to block-level `data-seg` on the
 * wrapper so tapping/highlighting still lands in the right place.
 */
import DOMPurify from 'dompurify';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdownLang from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import hljs from 'highlight.js/lib/core';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { marked } from 'marked';
import type { Segment } from './types';
import { findMathSpans, splitBlocks, splitUnitsWithOffsets, type Block } from './text';

hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('python', python);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('json', json);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('css', css);
hljs.registerLanguage('markdown', markdownLang);
hljs.registerLanguage('go', go);
hljs.registerLanguage('java', java);
hljs.registerLanguage('c', c);
hljs.registerLanguage('cpp', cpp);
hljs.registerLanguage('ruby', ruby);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('yaml', yaml);

marked.use({
  renderer: {
    code(token: { text: string; lang?: string }) {
      const code = typeof token === 'string' ? token : token.text;
      const lang = (typeof token === 'object' ? token.lang : undefined)?.trim().split(/\s+/)[0];
      let inner: string;
      try {
        inner = lang && hljs.getLanguage(lang)
          ? hljs.highlight(code, { language: lang }).value
          : escapeHtml(code);
      } catch {
        inner = escapeHtml(code);
      }
      return `<pre><code class="hljs">${inner}</code></pre>`;
    },
  },
});

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Resolve relative `src`/`href` URLs against the source article URL, so
 * images/links stored as `/img/cat.png` or `next.html` load from the origin
 * they came from instead of the app's own origin. Absolute URLs, fragments,
 * and scheme URLs (data:, mailto:) are left alone.
 */
function absolutizeUrls(html: string, baseUrl: string): string {
  return html.replace(/\b(src|href)="([^"]+)"/g, (m: string, attr: string, url: string) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('#')) return m;
    try {
      return `${attr}="${new URL(url, baseUrl).href}"`;
    } catch {
      return m;
    }
  });
}

/**
 * Render all blocks to sanitized HTML, wrappers carrying data-block.
 * LaTeX math spans are swapped for placeholders before `marked` runs and
 * replaced with KaTeX output after sanitization, so their markup is never
 * mangled by the Markdown parser or the sanitizer. When `baseUrl` is given,
 * relative image/link URLs are resolved against it.
 */
export function renderBlocks(markdown: string, baseUrl?: string): { html: string; blocks: Block[] } {
  const blocks = splitBlocks(markdown);
  const mathHtml: string[] = [];
  const extractMath = (raw: string): string => {
    let processed = raw;
    const spans = findMathSpans(raw);
    for (let s = spans.length - 1; s >= 0; s--) {
      const span = spans[s];
      let rendered: string;
      try {
        rendered = katex.renderToString(span.tex, {
          displayMode: span.display,
          throwOnError: false,
          strict: false,
        });
      } catch {
        rendered = escapeHtml(span.tex);
      }
      const token = `ZZPTTSMATH${mathHtml.length}ZZ`;
      mathHtml.push(rendered);
      processed = processed.slice(0, span.start) + token + processed.slice(span.end);
    }
    return processed;
  };
  const html = blocks
    .map((b, i) => {
      if (b.type === 'hr') return `<div class="md-block" data-block="${i}"><hr /></div>`;
      let raw: string;
      if (b.type === 'quote') raw = b.raw.split('\n').map((l) => `> ${l}`).join('\n');
      else raw = b.raw;
      if (b.type !== 'code') raw = extractMath(raw);
      const rendered = marked.parse(raw, { async: false, gfm: true, breaks: false }) as string;
      return `<div class="md-block" data-block="${i}">${rendered}</div>`;
    })
    .join('\n');
  let sanitized = DOMPurify.sanitize(html);
  if (baseUrl) sanitized = absolutizeUrls(sanitized, baseUrl);
  mathHtml.forEach((math, idx) => {
    sanitized = sanitized.replaceAll(`ZZPTTSMATH${idx}ZZ`, () => math);
  });
  return { html: sanitized, blocks };
}

const BLOCK_TAGS = new Set(['P', 'LI', 'TD', 'TH', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'DT', 'DD']);

/**
 * Collect text nodes of an element in reading order, with a virtual "\n"
 * separator inserted at block-element boundaries so adjacent list items /
 * table cells don't fuse into one giant sentence.
 */
function collectTextNodes(root: Element): { node: Text; virtStart: boolean }[] {
  const out: { node: Text; virtStart: boolean }[] = [];
  const walk = (el: Node) => {
    if (el.nodeType === Node.TEXT_NODE) {
      out.push({ node: el as Text, virtStart: false });
      return;
    }
    if (el.nodeType !== Node.ELEMENT_NODE) return;
    const elem = el as Element;
    if (elem.tagName === 'SCRIPT' || elem.tagName === 'STYLE') return;
    // Rendered math has no stable text form: treat it as a sentence boundary
    // and let the spoken (verbalized) segment carry it. Counts still line up
    // for prose around inline math, and display-only blocks fall back to a
    // block-level anchor like code blocks.
    if (elem.classList?.contains('katex')) {
      if (out.length > 0) out.push({ node: null as unknown as Text, virtStart: true });
      return;
    }
    const isBlock = BLOCK_TAGS.has(elem.tagName);
    if (isBlock && out.length > 0) out.push({ node: null as unknown as Text, virtStart: true });
    for (const child of [...elem.childNodes]) walk(child);
  };
  walk(root);
  return out;
}

/**
 * Wrap spoken sentences in the rendered DOM. Returns the number of segments
 * that received a dedicated span (for diagnostics/tests).
 */
export function annotateSentences(container: HTMLElement, segments: Segment[]): number {
  let annotated = 0;
  const wrappers = container.querySelectorAll<HTMLElement>('[data-block]');
  wrappers.forEach((wrapper) => {
    // Reset any annotation from a previous pass before re-annotating: stale
    // wrapper/row `data-seg` anchors must not survive alongside freshly
    // created sentence spans (a stale index equal to the active segment
    // would dim the whole block next to the real highlight), and old
    // sentence spans are unwrapped back to plain text so re-annotation
    // starts from the original rendered text instead of nesting spans.
    delete wrapper.dataset.seg;
    wrapper.classList.remove('active');
    wrapper.querySelectorAll('span.seg').forEach((span) => {
      span.replaceWith(...[...span.childNodes]);
    });
    wrapper.querySelectorAll('tr[data-seg]').forEach((tr) => {
      delete (tr as HTMLElement).dataset.seg;
      tr.classList.remove('seg-row', 'active');
    });
    const blockIndex = Number(wrapper.dataset.block);
    const blockSegs = segments.filter((s) => s.blockIndex === blockIndex);
    if (blockSegs.length === 0) return;

    const firstSeg = blockSegs[0].index;
    // Code blocks: highlight the whole block for its comment segments.
    if (wrapper.querySelector('pre')) {
      wrapper.dataset.seg = String(firstSeg);
      annotated += 1;
      return;
    }

    // Tables: spoken segments are one per data row (headers woven in), while
    // legacy segments also included the header row. Anchor each <tr> to its
    // segment when the counts line up either way; otherwise block-level.
    const table = wrapper.querySelector('table');
    if (table) {
      const trs = [...table.querySelectorAll('tr')];
      const dataTrs = trs.filter(
        (tr) => ![...tr.children].some((c) => c.tagName === 'TH'),
      );
      for (const candidate of [dataTrs, trs]) {
        if (candidate.length > 0 && candidate.length === blockSegs.length) {
          candidate.forEach((tr, k) => {
            (tr as HTMLElement).dataset.seg = String(blockSegs[k].index);
            tr.classList.add('seg-row');
          });
          annotated += candidate.length;
          return;
        }
      }
      wrapper.dataset.seg = String(firstSeg);
      return;
    }

    const nodes = collectTextNodes(wrapper);
    let virtualLen = 0;
    type Piece = { node: Text | null; start: number; end: number; offset: number };
    const pieces: Piece[] = [];
    let full = '';
    for (const { node, virtStart } of nodes) {
      if (virtStart || node === null) {
        full += '\n';
        virtualLen += 1;
        pieces.push({ node: null, start: full.length - 1, end: full.length, offset: 0 });
        continue;
      }
      // Hard-wrapped source lines keep their "\n" in the rendered text, and
      // Intl.Segmenter treats each line break as a sentence break — but
      // spoken segmentation collapsed newlines to spaces first (plainInline),
      // so per-line fragments never matched the spoken segments and the whole
      // block fell back to a block-level anchor. Map line breaks in real text
      // nodes to spaces (length-preserving, so offsets still line up with the
      // DOM nodes); the virtual "\n" separators inserted at block-element
      // boundaries above stay, so list items / table cells still break
      // sentences apart.
      const text = (node.textContent ?? '').replace(/[\r\n\u2028\u2029]/g, ' ');
      pieces.push({ node, start: full.length, end: full.length + text.length, offset: full.length });
      full += text;
    }
    void virtualLen;

    const units = splitUnitsWithOffsets(full);
    if (units.length !== blockSegs.length) {
      // Count drift (autolinks, footnote refs, …): block-level anchor only.
      wrapper.dataset.seg = String(firstSeg);
      return;
    }

    // Wrap sentence ranges back into their text nodes, back-to-front so
    // splitting earlier nodes cannot disturb offsets of later ones.
    for (let u = units.length - 1; u >= 0; u--) {
      const unit = units[u];
      const segIndex = blockSegs[u].index;
      const overlapping = pieces.filter(
        (p) => p.node && unit.start < p.end && unit.end > p.start,
      );
      for (let p = overlapping.length - 1; p >= 0; p--) {
        const piece = overlapping[p];
        const node = piece.node as Text;
        const from = Math.max(unit.start, piece.start) - piece.offset;
        const to = Math.min(unit.end, piece.end) - piece.offset;
        if (to <= from) continue;
        const mid = node.splitText(from);
        mid.splitText(to - from);
        const span = document.createElement('span');
        span.dataset.seg = String(segIndex);
        span.className = 'seg';
        mid.parentNode?.replaceChild(span, mid);
        span.appendChild(mid);
        annotated += 1;
      }
    }
  });
  return annotated;
}
