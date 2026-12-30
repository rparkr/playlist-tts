/**
 * Listening-time estimation.
 *
 * Durations are estimated from character counts and a learned
 * characters-per-second rate per (engine, voice). Observed samples are
 * folded in as a moving average (see db.recordStat); before any sample
 * exists we fall back to seeded defaults (~14 chars/sec ≈ 165 wpm at
 * rate 1.0, to be refined with M0 device measurements).
 */
import { getStat } from './db';

export const DEFAULT_CHARS_PER_SEC = 14;

export function statKey(engine: string, voice: string): string {
  return `${engine}|${voice || 'default'}`;
}

export async function charsPerSec(engine: string, voice: string): Promise<number> {
  const stat = await getStat(statKey(engine, voice));
  // A stats record may exist with only RTF data (charsPerSec still 0) if
  // synthesis was timed before any playback sample was recorded.
  return stat && stat.charsPerSec > 0 ? stat.charsPerSec : DEFAULT_CHARS_PER_SEC;
}

/**
 * Running-average real-time factor for an engine+voice, or null when no
 * synthesis has been timed yet. >1 means synthesis generates audio faster
 * than 1.0× playback consumes it, so playback rates up to that factor can
 * be sustained without generation falling behind.
 */
export async function realTimeFactor(engine: string, voice: string): Promise<number | null> {
  const stat = await getStat(statKey(engine, voice));
  return stat?.rtf != null && stat.rtf > 0 ? stat.rtf : null;
}

export function estimateSeconds(chars: number, cps: number, rate: number): number {
  if (chars <= 0 || cps <= 0) return 0;
  return chars / (cps * Math.max(0.1, rate));
}

export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }
  return m > 0 ? `${m}m ${String(rem).padStart(2, '0')}s` : `${rem}s`;
}

export function formatPercent(fraction: number): string {
  return `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
}
