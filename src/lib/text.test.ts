import { describe, expect, it } from 'vitest';
import {
  extractCodeSpeech,
  findMathSpans,
  plainInline,
  segmentize,
  splitUnits,
  titleFromMarkdown,
  verbalizeMath,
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

describe('table narration', () => {
  const tableSegs = (md: string) => segmentize(md, 'item1').filter((s) => s.kind === 'table');

  it('reads row number, then header and value for each cell', () => {
    const md = [
      '| Name | Age | City |',
      '|---|---|---|',
      '| Alice | 30 | New York |',
      '| Bob | 25 | Los Angeles |',
    ].join('\n');
    expect(tableSegs(md).map((s) => s.spoken)).toEqual([
      'Row 1 of 2. Name: Alice. Age: 30. City: New York.',
      'Row 2 of 2. Name: Bob. Age: 25. City: Los Angeles.',
    ]);
  });

  it('detects tables without outer pipes', () => {
    const segs = tableSegs('Name | Age\n--- | ---\nAlice | 30');
    expect(segs.map((s) => s.spoken)).toEqual(['Row 1 of 1. Name: Alice. Age: 30.']);
  });

  it('reads nested column headers together', () => {
    const md = [
      '| Results | Results |',
      '|---|---|',
      '| Accuracy | Loss |',
      '|---|---|',
      '| 0.9 | 0.1 |',
    ].join('\n');
    expect(tableSegs(md).map((s) => s.spoken)).toEqual([
      'Row 1 of 1. Results Accuracy: 0.9. Results Loss: 0.1.',
    ]);
  });

  it('reads HTML tables with colspan group headers together', () => {
    const md = '<table><thead><tr><th colspan="2">Results</th></tr>'
      + '<tr><th>Accuracy</th><th>Loss</th></tr></thead>'
      + '<tbody><tr><td>0.9</td><td>0.1</td></tr></tbody></table>';
    expect(tableSegs(md).map((s) => s.spoken)).toEqual([
      'Row 1 of 1. Results Accuracy: 0.9. Results Loss: 0.1.',
    ]);
  });

  it('speaks an empty-first-header column as the row label, and skips empty cells', () => {
    const md = '|  | Age | City |\n|---|---|---|\n| Alice | 30 |  |';
    expect(tableSegs(md).map((s) => s.spoken)).toEqual(['Row 1 of 1. Alice. Age: 30.']);
  });

  it('keeps long rows within the segment word cap without orphan fragments', () => {
    const longCell = Array(70).fill('word').join(' ');
    const segs = tableSegs(`| A | B |\n|---|---|\n| ${longCell} | x |`);
    expect(segs.length).toBeGreaterThan(1);
    for (const s of segs) {
      expect(s.spoken.split(/\s+/).length).toBeLessThanOrEqual(52);
      expect(s.spoken).not.toBe('Row 1 of 1. A:.');
    }
    expect(segs.map((s) => s.spoken).join(' ')).toContain('A: word word');
  });
});

describe('math speech', () => {
  it('verbalizes inline and display LaTeX instead of speaking raw source', () => {
    expect(plainInline('Energy is $E = mc^2$.')).toBe('Energy is E equals m c squared.');
    expect(plainInline(String.raw`See $$\frac{a}{b}$$ end.`)).toBe('See a over b end.');
    expect(plainInline(String.raw`Value \(x_i^2\) here.`)).toBe('Value x subscript i squared here.');
  });

  it('spells out fractions, roots, powers, and Greek letters', () => {
    expect(verbalizeMath(String.raw`\frac{-b \pm \sqrt{b^2-4ac}}{2a}`))
      .toBe('minus b plus or minus square root of b squared minus 4 a c over 2 a');
    expect(verbalizeMath(String.raw`\int_0^1 x^2 \, dx`)).toBe('integral subscript 0 to the power of 1 x squared d x');
  });

  it('does not mistake currency or code spans for math', () => {
    expect(plainInline('It costs $5 and $10 total.')).toBe('It costs $5 and $10 total.');
    expect(plainInline('Run `$x$` now.')).toBe('Run $x$ now.');
    expect(findMathSpans('![a](/img/$x$.png) then $y$').map((s) => s.tex)).toEqual(['y']);
    expect(plainInline('<img alt="a $x$ b" src="https://example.com/i.png">')).toBe('a $x$ b');
  });

  it('verbalizes math inside table cells', () => {
    const md = '| Formula | Value |\n|---|---|\n| $E=mc^2$ | 5 |';
    const segs = segmentize(md, 'item1').filter((s) => s.kind === 'table');
    expect(segs[0].spoken).toBe('Row 1 of 1. Formula: E equals m c squared. Value: 5.');
  });
});

describe('image speech', () => {
  it('reads Markdown image alt text and stays silent for empty alt', () => {
    expect(plainInline('![A cat](https://example.com/c.png) sits.')).toBe('A cat sits.');
    expect(plainInline('![](https://example.com/c.png) sits.')).toBe('sits.');
  });

  it('reads HTML img alt text', () => {
    expect(plainInline('<img src="https://example.com/c.png" alt="A cat"> sits.')).toBe('A cat sits.');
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
