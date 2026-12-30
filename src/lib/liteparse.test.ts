import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatLiteParseProgress } from './liteparseCore';
import {
  OCRIA_MODELS_TOTAL_BYTES,
  downloadOcriaModels,
  type OcriaModelFile,
} from './liteparseModels';

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

describe('formatLiteParseProgress', () => {
  it('shows MB, percent, and file name while downloading models', () => {
    const msg = formatLiteParseProgress({
      phase: 'downloading-models',
      download: {
        file: 'tablenet.onnx',
        fileLoaded: 12_000_000,
        fileTotal: 25_321_249,
        totalLoaded: 19_000_000,
        totalBytes: OCRIA_MODELS_TOTAL_BYTES,
        cached: false,
      },
    });
    expect(msg).toContain('19.0 MB');
    expect(msg).not.toContain('MB MB');
    expect(msg).toContain(`${Math.round((19_000_000 / OCRIA_MODELS_TOTAL_BYTES) * 100)}%`);
    expect(msg).toContain('tablenet.onnx');
  });

  it('reports page ranges while parsing', () => {
    expect(formatLiteParseProgress({ phase: 'parsing', startPage: 26, endPage: 50, totalPages: 312 }))
      .toBe('Parsing document — pages 26–50 of 312…');
    expect(formatLiteParseProgress({ phase: 'parsing', startPage: 12, endPage: 12, totalPages: 17 }))
      .toBe('Parsing document — page 12 of 17…');
  });

  it('appends a human-readable ETA while parsing when one is estimated', () => {
    const base = { phase: 'parsing', startPage: 26, endPage: 50, totalPages: 312 } as const;
    expect(formatLiteParseProgress({ ...base, etaMs: 45_000 }))
      .toBe('Parsing document — pages 26–50 of 312… (~45s left)');
    expect(formatLiteParseProgress({ ...base, etaMs: (9 * 60 + 40) * 1000 }))
      .toBe('Parsing document — pages 26–50 of 312… (~9m 40s left)');
    expect(formatLiteParseProgress({ ...base, etaMs: (1 * 60 + 5) * 60 * 1000 }))
      .toBe('Parsing document — pages 26–50 of 312… (~1h 5m left)');
  });
});

describe('OCRIA_MODEL_FILES', () => {
  it('pins sizes for the Latin + LayoutNet subset (~34 MB)', () => {
    expect(OCRIA_MODELS_TOTAL_BYTES).toBeGreaterThan(33_000_000);
    expect(OCRIA_MODELS_TOTAL_BYTES).toBeLessThan(35_000_000);
  });
});

describe('downloadOcriaModels', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('streams a file to completion and reports progress', async () => {
    const file: OcriaModelFile = { name: 'a.bin', size: 5, sha256: await sha256Hex('hello') };
    const chunks = [new TextEncoder().encode('he'), new TextEncoder().encode('llo')];
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => (chunks.length
            ? { done: false, value: chunks.shift() }
            : { done: true, value: undefined }),
        }),
      },
    }));

    const events: unknown[] = [];
    const files = await downloadOcriaModels((p) => events.push(p), { files: [file] });
    expect(new TextDecoder().decode(files.get('a.bin'))).toBe('hello');
    const last = events[events.length - 1] as { totalLoaded: number; file: string };
    expect(last.totalLoaded).toBe(5);
    expect(last.file).toBe('a.bin');
  });

  it('aborts with a stall message when no data arrives', async () => {
    const file: OcriaModelFile = { name: 'big.bin', size: 100, sha256: '' };
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => ({
      ok: true,
      status: 200,
      body: {
        getReader: () => {
          let reads = 0;
          return {
            read: () => {
              reads += 1;
              if (reads === 1) {
                return Promise.resolve({ done: false, value: new TextEncoder().encode('ab') });
              }
              // Second read hangs until the idle abort fires the signal.
              return new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => {
                  reject(new DOMException('Aborted', 'AbortError'));
                });
              });
            },
          };
        },
      },
    }));

    await expect(
      downloadOcriaModels(undefined, { files: [file], idleTimeoutMs: 30 }),
    ).rejects.toThrow(/big\.bin.*stalled|stalled.*big\.bin/s);
  });
});
