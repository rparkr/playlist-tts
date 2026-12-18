<script lang="ts">
  import { onSpeechVoicesChanged, speechVoices } from '../lib/engines';
  import { loadPhonon, phononLoaded, phononVoices } from '../lib/phonon';
  import { player } from '../lib/player.svelte';
  import { testConnection } from '../lib/server';
  import { saveSettings, setRate, setVoice, settings, updateSettings } from '../lib/settings.svelte';
  import type { EngineId } from '../lib/types';

  interface Props {
    open: boolean;
    onClose: () => void;
    onToast: (msg: string, isError?: boolean) => void;
    onClearAll: () => Promise<void>;
  }

  let { open, onClose, onToast, onClearAll }: Props = $props();

  let deviceVoices = $state<SpeechSynthesisVoice[]>([]);
  let phononVoiceList = $state<string[]>([]);
  let modelProgress = $state('');
  let serverStatus = $state('');
  let storageText = $state('');
  let confirmClear = $state(false);

  const LANGS = [
    ['en', 'English'], ['fr', 'French'], ['de', 'German'], ['es', 'Spanish'],
    ['pt', 'Portuguese'], ['ar', 'Arabic'], ['hi', 'Hindi'], ['ko', 'Korean'],
    ['pl', 'Polish'], ['sv', 'Swedish'], ['fi', 'Finnish'], ['no', 'Norwegian'],
    ['it', 'Italian'], ['nl', 'Dutch'], ['ja', 'Japanese'], ['none', 'None (raw text)'],
  ] as const;

  $effect(() => {
    if (!open) return;
    deviceVoices = speechVoices();
    phononVoiceList = phononVoices();
    const off = onSpeechVoicesChanged(() => { deviceVoices = speechVoices(); });
    void navigator.storage?.estimate?.().then((e) => {
      const used = e.usage ?? 0;
      const quota = e.quota ?? 0;
      storageText = quota > 0
        ? `${(used / 1048576).toFixed(1)} MB used of ${(quota / 1048576).toFixed(0)} MB available`
        : `${(used / 1048576).toFixed(1)} MB used locally`;
    });
    return off;
  });

  async function loadModel(): Promise<void> {
    modelProgress = 'Loading Phonon model…';
    try {
      const totals = new Map<string, { loaded: number; total: number }>();
      await loadPhonon(settings.phononLang, (p) => {
        totals.set(p.file, { loaded: p.loaded, total: p.total });
        let loaded = 0;
        let total = 0;
        for (const t of totals.values()) { loaded += t.loaded; total += t.total; }
        modelProgress = total > 0
          ? `Downloading model… ${Math.round((loaded / total) * 100)}% (${p.file})`
          : 'Loading model…';
      });
      phononVoiceList = phononVoices();
      modelProgress = `Phonon ready (${phononLoaded() ? phononVoiceList.length : 0} voices).`;
      onToast('Phonon model loaded.');
    } catch (e) {
      modelProgress = '';
      onToast(`Phonon failed to load: ${e instanceof Error ? e.message : String(e)}`, true);
    }
  }

  async function testServer(): Promise<void> {
    serverStatus = 'Contacting server…';
    try {
      const h = await testConnection();
      serverStatus = h.batchTts
        ? 'Connected. Server batch TTS (ptts) is available.'
        : 'Connected, but server batch TTS (ptts) is not installed there.';
      onToast('Server connection OK.');
    } catch (e) {
      serverStatus = e instanceof Error ? e.message : String(e);
      onToast(serverStatus, true);
    }
  }

  async function clearModelCaches(): Promise<void> {
    try {
      const mod = await import('phonon-tts');
      mod.clearCache();
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.includes('phonon') || k.includes('liteparse') || k.includes('huggingface')).map((k) => caches.delete(k)));
      onToast('Model caches cleared. Reload the page to unload the model in memory.');
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e), true);
    }
  }

  function pickEngine(engine: EngineId): void {
    updateSettings({ engine });
    void player.applySettingsChanged();
  }

  function voiceChanged(engine: EngineId, value: string): void {
    setVoice(engine, value);
    void player.applySettingsChanged();
  }

  function rateChanged(value: number): void {
    setRate(settings.engine, value);
    void player.applySettingsChanged();
  }
</script>

{#if open}
  <div class="backdrop" onclick={onClose} role="presentation"></div>
  <section class="sheet sheet-sm sheet-scroll" aria-label="Settings">
    <header class="sheet-head">
      <h2>Settings</h2>
      <button class="icon-btn" onclick={onClose} aria-label="Close settings">✕</button>
    </header>

    <h3>Companion server</h3>
    <label>
      Server URL
      <input
        type="url"
        bind:value={settings.serverUrl}
        placeholder="http://localhost:8000"
        onchange={() => saveSettings()}
      />
    </label>
    <label>
      Server token (optional)
      <input
        type="password"
        bind:value={settings.serverToken}
        placeholder="Shared token if your server requires one"
        onchange={() => saveSettings()}
      />
    </label>
    <p class="hint">Used for fetching articles/PDFs, YouTube transcripts, and server batch TTS. Leave empty to run fully on-device.</p>
    <button class="small" onclick={() => void testServer()}>Test connection</button>
    {#if serverStatus}<p class="hint" aria-live="polite">{serverStatus}</p>{/if}

    <h3>Speech engine</h3>
    <div class="tabs" role="tablist" aria-label="Speech engine">
      <button role="tab" class:selected={settings.engine === 'speech'} aria-selected={settings.engine === 'speech'} onclick={() => pickEngine('speech')}>Device voice</button>
      <button role="tab" class:selected={settings.engine === 'phonon'} aria-selected={settings.engine === 'phonon'} onclick={() => pickEngine('phonon')}>Phonon (on-device)</button>
      <button role="tab" class:selected={settings.engine === 'batch'} aria-selected={settings.engine === 'batch'} onclick={() => pickEngine('batch')}>Batch audio</button>
    </div>

    {#if settings.engine === 'speech'}
      <label>
        Voice
        <select value={settings.voices.speech} onchange={(e) => voiceChanged('speech', (e.target as HTMLSelectElement).value)}>
          <option value="">System default</option>
          {#each deviceVoices as v (v.voiceURI)}
            <option value={v.voiceURI}>{v.name} ({v.lang})</option>
          {/each}
        </select>
      </label>
      {#if deviceVoices.length === 0}<p class="hint">No device voices reported yet — they usually appear a moment after load.</p>{/if}
    {:else}
      <label>
        Language
        <select
          value={settings.phononLang}
          onchange={(e) => { updateSettings({ phononLang: (e.target as HTMLSelectElement).value }); onToast('Language applies after reloading the page (or clearing model caches and reloading).'); }}
        >
          {#each LANGS as [code, label] (code)}<option value={code}>{label}</option>{/each}
        </select>
      </label>
      <label>
        Voice
        {#if phononVoiceList.length}
          <select value={settings.voices[settings.engine]} onchange={(e) => voiceChanged(settings.engine, (e.target as HTMLSelectElement).value)}>
            <option value="">Model default</option>
            {#each phononVoiceList as name (name)}<option value={name}>{name}</option>{/each}
          </select>
        {:else}
          <input
            value={settings.voices[settings.engine]}
            placeholder="Model default (load the model to list voices)"
            onchange={(e) => voiceChanged(settings.engine, (e.target as HTMLInputElement).value)}
          />
        {/if}
      </label>
      <button class="small" onclick={() => void loadModel()}>{phononLoaded() ? 'Reload Phonon model' : 'Download / load Phonon model'}</button>
      {#if modelProgress}<p class="hint" aria-live="polite">{modelProgress}</p>{/if}
      <p class="hint">
        {#if settings.engine === 'phonon'}
          Streams synthesis on-device; the next sentences are synthesized while the current one plays.
        {:else}
          Plays pregenerated files (generate them from the playlist’s audio button). Keeps playing with the screen locked.
        {/if}
      </p>
    {/if}

    <label>
      Playback rate: {settings.rates[settings.engine].toFixed(2)}×
      <input
        type="range"
        min="0.5"
        max="2"
        step="0.05"
        value={settings.rates[settings.engine]}
        oninput={(e) => setRate(settings.engine, Number((e.target as HTMLInputElement).value))}
        onchange={(e) => rateChanged(Number((e.target as HTMLInputElement).value))}
      />
    </label>

    <h3>Appearance &amp; data</h3>
    <div class="tabs" role="tablist" aria-label="Theme">
      <button role="tab" class:selected={settings.theme === 'dark'} aria-selected={settings.theme === 'dark'} onclick={() => updateSettings({ theme: 'dark' })}>Dark</button>
      <button role="tab" class:selected={settings.theme === 'light'} aria-selected={settings.theme === 'light'} onclick={() => updateSettings({ theme: 'light' })}>Light</button>
    </div>
    {#if storageText}<p class="hint">{storageText}</p>{/if}
    <div class="btn-row">
      <button class="small" onclick={() => void clearModelCaches()}>Clear model caches</button>
      {#if confirmClear}
        <button class="small danger" onclick={async () => { confirmClear = false; await onClearAll(); }}>Confirm — delete all local data</button>
      {:else}
        <button class="small danger" onclick={() => { confirmClear = true; }}>Delete all local data…</button>
      {/if}
    </div>
  </section>
{/if}
