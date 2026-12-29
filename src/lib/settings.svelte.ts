/**
 * Reactive settings, persisted to localStorage.
 *
 * Voice selection and playback rate are remembered *per engine*, so switching
 * between SpeechSynthesis / Phonon / batch playback restores each one's last
 * configuration. This (plus the persisted player position in player.svelte.ts)
 * is what makes listening resumable across page reloads.
 */
import type { EngineId, Settings } from './types';

const KEY = 'ptts.settings.v1';

const defaults: Settings = {
  theme: 'dark',
  engine: 'speech',
  voices: { speech: '', phonon: '', batch: '' },
  phononLang: 'en',
  rates: { speech: 1, phonon: 1, batch: 1 },
  serverUrl: '',
  serverToken: '',
  articleFocus: true,
};

function load(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return structuredClone(defaults);
    const parsed = JSON.parse(raw) as Partial<Settings>;
    return {
      ...structuredClone(defaults),
      ...parsed,
      voices: { ...defaults.voices, ...(parsed.voices ?? {}) },
      rates: { ...defaults.rates, ...(parsed.rates ?? {}) },
      articleFocus: typeof parsed.articleFocus === 'boolean' ? parsed.articleFocus : true,
    };
  } catch {
    return structuredClone(defaults);
  }
}

export const settings = $state<Settings>(load());

export function saveSettings(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    /* storage full/blocked: settings simply won't persist */
  }
  applyTheme();
}

export function updateSettings(patch: Partial<Settings>): void {
  Object.assign(settings, patch);
  saveSettings();
}

export function setVoice(engine: EngineId, voice: string): void {
  settings.voices[engine] = voice;
  saveSettings();
}

export function setRate(engine: EngineId, rate: number): void {
  // Rates are offered in 0.1× steps from 0.5× to 3.0×.
  settings.rates[engine] = Math.round(Math.min(3, Math.max(0.5, rate)) * 10) / 10;
  saveSettings();
}

export function applyTheme(): void {
  document.documentElement.dataset.theme = settings.theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute(
    'content',
    settings.theme === 'dark' ? '#0f172a' : '#faf5f0',
  );
}
