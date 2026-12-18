import { describe, expect, it } from 'vitest';
import {
  extractCodeSpeech,
  plainInline,
  segmentize,
  splitUnits,
  titleFromMarkdown,
} from './text';

describe('plainInline', () => {
  it('drops link URLs but keeps link text', () => {
    expect(plainInline('See [the docs](https://example.com/x) now.')).toBe('See the docs now.');
  });
  it('strips emphasis, code ticks, and heading hashtags', () => {
    expect(plainInline('**Bold** and `code` and *em*')).toBe('Bold and code and em');
  });
  it('drops autolinks entirely', () => {
    expect(plainInline('Visit <https://example.com> today')).toBe('Visit today');
  });
});

describe('splitUnits', () => {
  it('keeps sentences separate', () => {
    expect(splitUnits('One sentence. Two sentences!')).toEqual(['One sentence.', 'Two sentences!']);
  });
  it('splits sentences longer than 50 words at clause boundaries', () => {
    const clause = 'alpha beta gamma delta epsilon zeta eta theta iota kappa';
    const long = Array(8).fill(clause).join(', ') + '.';
    const units = splitUnits(long);
    expect(units.length).toBeGreaterThan(1);
    for (const u of units) expect(u.split(/\s+/).length).toBeLessThanOrEqual(52);
    expect(units.join(' ')).toContain('alpha');
  });
  it('does not split on abbreviations like Dr.', () => {
    const units = splitUnits('Dr. Smith went to Washington. He was happy.');
    expect(units[0]).toContain('Dr. Smith');
  });
});

describe('extractCodeSpeech', () => {
  it('reads only comments and docstrings, never code', () => {
    const code = [
      '// greet the user',
      'const x = computeValue(1, 2);',
      '# hash comment',
      '"""Module docstring.',
      'Second line of docs."""',
      'def f(): pass',
    ].join('\n');
    const spoken = extractCodeSpeech(code);
    expect(spoken).toContain('greet the user');
    expect(spoken).toContain('hash comment');
    expect(spoken).toContain('Module docstring');
    expect(spoken).not.toContain('computeValue');
    expect(spoken).not.toContain('def f');
  });
});

describe('segmentize', () => {
  const md = [
    '# Introduction',
    '',
    'Hello **world**. This is [a link](https://example.com).',
    '',
    '## Code section',
    '',
    '```python',
    '# explain this function',
    'x = 1 + 2',
    '```',
    '',
    '- First item',
    '- Second item here',
  ].join('\n');

  it('assigns sections from headings', () => {
    const segs = segmentize(md, 'item1');
    const codeSeg = segs.find((s) => s.kind === 'code-comment');
    expect(codeSeg?.sectionTitle).toBe('Code section');
    expect(codeSeg?.spoken).toBe('explain this function');
  });

  it('never speaks heading hashes or link URLs', () => {
    const segs = segmentize(md, 'item1');
    const joined = segs.map((s) => s.spoken).join(' ');
    expect(joined).not.toContain('#');
    expect(joined).not.toContain('https://');
    expect(joined).not.toContain('x = 1');
    expect(segs[0].spoken).toBe('Introduction');
    expect(segs[0].kind).toBe('heading');
  });
});

describe('titleFromMarkdown', () => {
  it('prefers the first heading', () => {
    expect(titleFromMarkdown('Intro line.\n\n# Real Title\n\nBody.', 'fb')).toBe('Real Title');
  });
  it('falls back to first line then fallback', () => {
    expect(titleFromMarkdown('Just a first line here.\nMore.', 'fb')).toBe('Just a first line here.');
    expect(titleFromMarkdown('', 'fb')).toBe('fb');
  });
});
