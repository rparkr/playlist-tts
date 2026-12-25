import { describe, expect, it } from 'vitest';
import { timeStretchPcm } from './engines';

const SR = 24000;
const FREQ = 220;

function sine(seconds: number): Float32Array {
  const pcm = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin((2 * Math.PI * FREQ * i) / SR) * 0.8;
  return pcm;
}

/** Estimate frequency from positive zero crossings of the middle half. */
function estimateFreq(pcm: Float32Array): number {
  const start = Math.floor(pcm.length * 0.25);
  const end = Math.floor(pcm.length * 0.75);
  let crossings = 0;
  for (let i = start + 1; i < end; i++) {
    if (pcm[i - 1] < 0 && pcm[i] >= 0) crossings++;
  }
  return (crossings * SR) / (end - start);
}

describe('timeStretchPcm', () => {
  it('returns the input unchanged at unity rate', () => {
    const pcm = sine(1);
    expect(timeStretchPcm(pcm, 1)).toBe(pcm);
  });

  it('shortens at 2x without changing pitch', () => {
    const pcm = sine(1);
    const out = timeStretchPcm(pcm, 2);
    expect(out.length).toBeLessThan(pcm.length * 0.55);
    expect(out.length).toBeGreaterThan(pcm.length * 0.45);
    expect(estimateFreq(out)).toBeCloseTo(FREQ, -1);
  });

  it('lengthens at 0.5x without changing pitch', () => {
    const pcm = sine(1);
    const out = timeStretchPcm(pcm, 0.5);
    expect(out.length).toBeGreaterThan(pcm.length * 1.8);
    expect(out.length).toBeLessThan(pcm.length * 2.2);
    expect(estimateFreq(out)).toBeCloseTo(FREQ, -1);
  });

  it('keeps pitch at 3x', () => {
    const out = timeStretchPcm(sine(1), 3);
    expect(out.length).toBeLessThan(SR * 0.45);
    expect(estimateFreq(out)).toBeCloseTo(FREQ, -1);
  });
});
