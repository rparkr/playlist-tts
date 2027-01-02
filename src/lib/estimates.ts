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

/** Where batch audio was generated: the companion server, or this device. */
export type BatchRtfSource = 'server' | 'device';

/**
 * Return the stats key for batch real-time factor samples from one source.
 *
 * Server and on-device generation run at very different speeds, so their
 * samples must never be averaged together under the shared `batch` key
 * (which still holds the source-independent chars/sec estimate).
 *
 * @param source - Whether the audio was generated on the server or on-device.
 * @param voice - Batch voice the samples were measured with.
 * @returns Stats key for that source+voice pair.
 */
export function batchRtfStatKey(source: BatchRtfSource, voice: string): string {
  return statKey(source === 'server' ? 'batch-server' : 'batch-device', voice);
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

/**
 * Return the measured batch real-time factors for a voice, split by source.
 *
 * @param voice - Batch voice to look up.
 * @returns Running-average RTF per source (`server` / `device`), each `null`
 *   until audio has been generated that way with this voice.
 */
export async function batchRealTimeFactors(
  voice: string,
): Promise<Record<BatchRtfSource, number | null>> {
  const [serverStat, deviceStat] = await Promise.all([
    getStat(batchRtfStatKey('server', voice)),
    getStat(batchRtfStatKey('device', voice)),
  ]);
  const rtfOf = (stat: Awaited<ReturnType<typeof getStat>>): number | null =>
    stat?.rtf != null && stat.rtf > 0 ? stat.rtf : null;
  return { server: rtfOf(serverStat), device: rtfOf(deviceStat) };
}

export function estimateSeconds(chars: number, cps: number, rate: number): number {
  if (chars <= 0 || cps <= 0) return 0;
  return chars / (cps * Math.max(0.1, rate));
}

/** One timed progress sample from a batch-generation job. */
export interface GenerationSample {
  /** Wall-clock timestamp (ms) when the sample was taken. */
  atMs: number;
  /** Characters finished by `atMs`. */
  charsDone: number;
}

/** Characters that must have been timed in the recent window before an ETA is shown. */
const MIN_ETA_CHARS = 300;
/** Window of recent characters the generation rate is timed over. */
const ETA_WINDOW_CHARS = 3000;

/**
 * Estimate the milliseconds until a batch-generation job finishes.
 *
 * Times the characters finished over a recent window of `samples` (at
 * least one step back, at most `ETA_WINDOW_CHARS` of characters) so the
 * estimate tracks mid-job changes in the per-character synthesis cost
 * and sheds the one-time model-load spike of the first sample — the same
 * approach as the LiteParse page ETA. Returns `null` until at least
 * `MIN_ETA_CHARS` have been timed, and `0` once everything is done.
 *
 * @param samples - Timestamped progress samples, oldest first.
 * @param totalChars - Total characters across all segments in the job.
 * @returns Estimated remaining milliseconds, or `null` when not yet estimable.
 */
export function estimateGenerationEtaMs(
  samples: GenerationSample[],
  totalChars: number,
): number | null {
  if (samples.length < 2 || totalChars <= 0) return null;
  const last = samples[samples.length - 1];
  if (!last || last.charsDone <= 0) return null;
  if (last.charsDone >= totalChars) return 0;
  let baseIndex = samples.length - 1;
  while (baseIndex > 0) {
    const prevDiff = last.charsDone - samples[baseIndex - 1]!.charsDone;
    // Always step back at least one sample; after that, stop once outside the window.
    if (prevDiff > ETA_WINDOW_CHARS && baseIndex < samples.length - 1) break;
    baseIndex -= 1;
  }
  const base = samples[baseIndex]!;
  const timedChars = last.charsDone - base.charsDone;
  const timedMs = last.atMs - base.atMs;
  if (timedChars < MIN_ETA_CHARS || timedMs <= 0) return null;
  return (timedMs * (totalChars - last.charsDone)) / timedChars;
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
