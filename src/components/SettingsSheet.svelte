<script lang="ts">
  import { X } from 'lucide-svelte';
  import { onSpeechVoicesChanged, speechVoices } from '../lib/engines';
  import {
    cachedCatalogVoices, fetchCatalogVoices, groupVoices, loadPhonon, phononLoaded,
    phononVoices, type CatalogVoice,
  } from '../lib/phonon';
  import {
    clearAllBatchAudio, clearCacheGroup, clearSegmentAudio, formatBytes, getStorageBreakdown,
    type CacheGroupId, type StorageBreakdown,
  } from '../lib/storage';
  import { player } from '../lib/player.svelte';
  import { batchRealTimeFactors, realTimeFactor } from '../lib/estimates';
  import { fetchServerVoices, hasServer, testConnection, type ServerVoice } from '../lib/server';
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
  let catalogVoices = $state<CatalogVoice[]>([]);
  let serverVoiceList = $state<ServerVoice[]>([]);
  let serverVoiceStatus = $state('');
  let modelProgress = $state('');
  let serverStatus = $state('');
  let breakdown = $state<StorageBreakdown | null>(null);
  let storageLoading = $state(false);
  /** Key of the storage row currently clearing, to disable its button. */
  let clearingKey = $state('');
  let confirmClear = $state(false);
  /** Running-average real-time factor for the selected engine+voice, when measured. */
  let engineRtf = $state<number | null>(null);
  /** Batch RTFs kept separate by generation source (server vs this device). */
  let batchRtf = $state<{ server: number | null; device: number | null }>({ server: null, device: null });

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
    // The public Phonon catalog lists every voice beyond the model's bundled
    // default; the companion server lists the same catalog for batch TTS.
    catalogVoices = cachedCatalogVoices();
    void fetchCatalogVoices().then((v) => { catalogVoices = v; }).catch(() => {});
    if (hasServer()) void loadServerVoices();
    const off = onSpeechVoicesChanged(() => { deviceVoices = speechVoices(); });
    void refreshStorage();
    return off;
  });

  // Refresh the real-time factor whenever the sheet opens or the selected
  // engine/voice changes. Device speech synthesizes while speaking, so it
  // has no generation step to measure. Batch RTFs are fetched per source:
  // server and on-device generation run at different speeds.
  $effect(() => {
    if (!open) return;
    const engine = settings.engine;
    const voice = engine === 'phonon' ? settings.voices.phonon : engine === 'batch' ? settings.voices.batch : '';
    engineRtf = null;
    batchRtf = { server: null, device: null };
    if (engine === 'speech') return;
    if (engine === 'batch') {
      void batchRealTimeFactors(voice).then((v) => {
        if (settings.engine === 'batch' && settings.voices.batch === voice) batchRtf = v;
      }).catch(() => {});
      return;
    }
    void realTimeFactor(engine, voice).then((v) => {
      if (settings.engine === engine && settings.voices.phonon === voice) engineRtf = v;
    }).catch(() => {});
  });

  function langMatches(language?: string | null): boolean {
    return !language || settings.phononLang === 'none' || language === settings.phononLang;
  }

  /** Bundled/registered Phonon voices plus catalog voices for the selected language. */
  const phononOptions = $derived.by(() => {
    const names: string[] = [];
    const add = (n?: string) => { if (n && !names.includes(n)) names.push(n); };
    phononVoiceList.forEach(add);
    catalogVoices.filter((v) => langMatches(v.language)).forEach((v) => add(v.name));
    const selected = settings.voices.phonon;
    if (selected && !names.includes(selected)) names.unshift(selected);
    return names;
  });

  /** Voices offered by the companion server (batch), for the selected language. */
  const batchOptions = $derived.by(() => {
    const names: string[] = [];
    const add = (n?: string) => { if (n && !names.includes(n)) names.push(n); };
    serverVoiceList.filter((v) => langMatches(v.language)).forEach((v) => add(v.name));
    const selected = settings.voices.batch;
    if (selected && !names.includes(selected)) names.unshift(selected);
    return names;
  });

  /** Gender/language lookup used to group voices beyond the static metadata. */
  const genderByName = $derived.by(() => {
    const m: Record<string, string> = {};
    for (const v of catalogVoices) if (v.gender) m[v.name] = v.gender;
    for (const v of serverVoiceList) if (v.gender) m[v.name] = v.gender;
    return m;
  });
  const languageByName = $derived.by(() => {
    const m: Record<string, string> = {};
    for (const v of catalogVoices) if (v.language) m[v.name] = v.language;
    for (const v of serverVoiceList) if (v.language) m[v.name] = v.language;
    return m;
  });

  // Grouped by dialect (US/British English) → gender → name; character voices excluded.
  const phononGroups = $derived(groupVoices(phononOptions, { genders: genderByName, languages: languageByName }));
  const batchGroups = $derived(groupVoices(batchOptions, { genders: genderByName, languages: languageByName }));

  async function loadServerVoices(): Promise<void> {
    serverVoiceStatus = '';
    try {
      const { voices, batchTts } = await fetchServerVoices();
      serverVoiceList = voices;
      if (!batchTts) serverVoiceStatus = 'Server has no batch TTS (ptts) installed, so it offers no voices.';
      else if (!voices.length) serverVoiceStatus = 'Server returned no voices.';
    } catch (e) {
      serverVoiceList = [];
      serverVoiceStatus = e instanceof Error ? e.message : String(e);
    }
  }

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
      catalogVoices = cachedCatalogVoices();
      const bundled = phononLoaded() ? phononVoiceList.length : 0;
      modelProgress = `Phonon ready (${bundled} bundled voice${bundled === 1 ? '' : 's'}, ${catalogVoices.length} in the voice catalog).`;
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
      if (h.batchTts) void loadServerVoices();
    } catch (e) {
      serverStatus = e instanceof Error ? e.message : String(e);
      onToast(serverStatus, true);
    }
  }

  async function refreshStorage(): Promise<void> {
    storageLoading = true;
    try {
      breakdown = await getStorageBreakdown();
    } catch {
      breakdown = null;
    } finally {
      storageLoading = false;
    }
  }

  /** Total line for the Storage section, from the origin-wide estimate. */
  const storageTotalText = $derived.by(() => {
    if (!breakdown) return storageLoading ? 'Measuring storage…' : '';
    if (breakdown.originUsage === null) return 'Storage usage unavailable in this browser.';
    const used = formatBytes(breakdown.originUsage);
    return breakdown.originQuota !== null
      ? `${used} used of ${formatBytes(breakdown.originQuota)} available`
      : `${used} used locally`;
  });

  interface StorageRow {
    key: string;
    title: string;
    detail: string;
    bytes: number;
    /** Clear action for the row's button; absent rows have no button. */
    action?: 'batch' | 'segment' | CacheGroupId;
    actionLabel?: string;
  }

  /** One row per storage owner, each with its own size and (where safe) clear button. */
  const storageRows = $derived.by<StorageRow[]>(() => {
    if (!breakdown) return [];
    const b = breakdown;
    const fmtParts: string[] = [];
    if (b.batchAudio.wavEntries) fmtParts.push(`${b.batchAudio.wavEntries} WAV`);
    if (b.batchAudio.webmEntries) fmtParts.push(`${b.batchAudio.webmEntries} WebM/Opus`);
    if (b.batchAudio.otherEntries) fmtParts.push(`${b.batchAudio.otherEntries} other`);
    const rows: StorageRow[] = [
      {
        key: 'batch',
        title: 'Batch audio',
        detail: b.batchAudio.entries
          ? `${b.batchAudio.entries} item${b.batchAudio.entries === 1 ? '' : 's'} (${fmtParts.join(' · ') || 'audio'}) — clear per item from its playlist audio button`
          : 'Pregenerated audio files. Generate them from a playlist item’s audio button.',
        bytes: b.batchAudio.bytes,
        action: 'batch',
        actionLabel: 'Clear all batch audio',
      },
      {
        key: 'segment',
        title: 'On-device segment cache',
        detail: b.segmentAudio.entries
          ? `${b.segmentAudio.entries} segment${b.segmentAudio.entries === 1 ? '' : 's'} cached; up to ${formatBytes(b.segmentAudio.maxBytes)} kept (oldest evicted)`
          : `Replay cache for on-device synthesis; up to ${formatBytes(b.segmentAudio.maxBytes)} kept.`,
        bytes: b.segmentAudio.bytes,
        action: 'segment',
        actionLabel: 'Clear segment cache',
      },
    ];
    for (const c of b.caches) {
      const actionable = c.id !== 'other';
      rows.push({
        key: `cache:${c.id}`,
        title: c.label,
        detail: `${c.description}${c.entries ? ` (${c.entries} file${c.entries === 1 ? '' : 's'})` : ''}`,
        bytes: c.bytes,
        ...(actionable ? { action: c.id as CacheGroupId, actionLabel: `Clear ${c.label.toLowerCase()}` } : {}),
      });
    }
    rows.push({
      key: 'library',
      title: 'Library text',
      detail: 'Playlists, item text, and segments (approximate). Removed by deleting items or all local data below.',
      bytes: b.libraryTextBytes,
    });
    if (b.unaccountedBytes !== null && b.unaccountedBytes >= 1024 * 1024) {
      rows.push({
        key: 'unaccounted',
        title: 'Browser bookkeeping',
        detail: 'The remainder of the browser’s total that is not itemized above (storage overhead varies by browser).',
        bytes: b.unaccountedBytes,
      });
    }
    return rows;
  });

  async function clearStorageRow(row: StorageRow): Promise<void> {
    if (!row.action || clearingKey) return;
    clearingKey = row.key;
    try {
      if (row.action === 'batch') {
        await clearAllBatchAudio();
        // Drop the player's in-memory copy of any loaded batch file too.
        if (player.hasAudio && player.itemId) await player.removeAudio(player.itemId).catch(() => {});
        onToast('All batch audio cleared. Regenerate from a playlist item’s audio button.');
      } else if (row.action === 'segment') {
        await clearSegmentAudio();
        onToast('Segment audio cache cleared.');
      } else {
        await clearCacheGroup(row.action);
        onToast(`${row.title} cleared. Reload the page to unload anything held in memory; the next use re-downloads.`);
      }
      await refreshStorage();
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      clearingKey = '';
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
      <button class="icon-btn" onclick={onClose} aria-label="Close settings"><X size={20} aria-hidden="true" /></button>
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
    <div class="switch-row">
      <button
        type="button"
        class="switch"
        role="switch"
        aria-checked={settings.serverPdfParsing}
        aria-label="Parse PDFs/images on the server"
        disabled={!hasServer()}
        onclick={() => updateSettings({ serverPdfParsing: !settings.serverPdfParsing })}
      ><span class="knob" aria-hidden="true"></span></button>
      <span>Parse PDFs/images on the server</span>
    </div>
    <p class="hint">
      Off by default: PDFs and images are parsed on this device and everything works offline. When on (and a server
      URL is set above), files are uploaded to your server for native LiteParse — much faster on scanned documents.
      Requires the server's <code>pdf</code> extra; if a server parse fails, the app falls back to on-device parsing.
    </p>

    <h3>Speech engine</h3>
    <div class="tabs" role="tablist" aria-label="Speech engine">
      <button role="tab" class:selected={settings.engine === 'speech'} aria-selected={settings.engine === 'speech'} onclick={() => pickEngine('speech')}>Device voice</button>
      <button role="tab" class:selected={settings.engine === 'phonon'} aria-selected={settings.engine === 'phonon'} onclick={() => pickEngine('phonon')}>Phonon (on-device)</button>
      <button role="tab" class:selected={settings.engine === 'batch'} aria-selected={settings.engine === 'batch'} onclick={() => pickEngine('batch')}>Batch audio</button>
    </div>

    {#if settings.engine === 'speech'}
      <p class="hint">Device voice synthesizes as it speaks, so there is no generation step to keep up with playback — the real-time factor doesn't apply at any rate.</p>
    {:else if engineRtf !== null && settings.engine === 'phonon'}
      <p class="hint" aria-live="polite">Synthesis speed: <strong>{engineRtf.toFixed(1)}× real time</strong> — rates up to about {engineRtf.toFixed(1)}× should keep generation ahead of playback.</p>
    {:else if settings.engine === 'batch' && (batchRtf.server !== null || batchRtf.device !== null)}
      <p class="hint" aria-live="polite">
        Generation speed:
        {#if batchRtf.server !== null}<strong>{batchRtf.server.toFixed(1)}× real time</strong> on the server{:else}not measured on the server yet{/if},
        {#if batchRtf.device !== null}<strong>{batchRtf.device.toFixed(1)}× real time</strong> on this device{:else}not measured on this device yet{/if}
        — playback of pregenerated audio isn't limited by this.
      </p>
    {:else if settings.engine === 'phonon'}
      <p class="hint">No synthesis-speed measurement for this voice yet — play a sentence or two and the real-time factor will appear here.</p>
    {:else}
      <p class="hint">Pregenerated audio — its playback speed isn't limited by generation speed. Generating on the server or on this device measures each speed separately here.</p>
    {/if}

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
        {#if settings.engine === 'phonon'}
          <select value={settings.voices.phonon} onchange={(e) => voiceChanged('phonon', (e.target as HTMLSelectElement).value)}>
            <option value="">Model default</option>
            {#each phononGroups as g (g.label)}
              <optgroup label={g.label}>
                {#each g.voices as name (name)}<option value={name}>{name}</option>{/each}
              </optgroup>
            {/each}
          </select>
        {:else if hasServer()}
          <select value={settings.voices.batch} onchange={(e) => voiceChanged('batch', (e.target as HTMLSelectElement).value)}>
            <option value="">Model default</option>
            {#each batchGroups as g (g.label)}
              <optgroup label={g.label}>
                {#each g.voices as name (name)}<option value={name}>{name}</option>{/each}
              </optgroup>
            {/each}
          </select>
        {:else}
          <input
            value={settings.voices.batch}
            placeholder="Model default (e.g. Russell)"
            onchange={(e) => voiceChanged('batch', (e.target as HTMLInputElement).value)}
          />
        {/if}
      </label>
      {#if settings.engine === 'phonon' && catalogVoices.length === 0}
        <p class="hint">Loading the voice catalog… Bundled model voices appear after loading the model below.</p>
      {:else if settings.engine === 'batch' && !hasServer()}
        <p class="hint">Set the server URL above to list its voices. Typing a catalog voice name also works.</p>
      {:else if settings.engine === 'batch' && serverVoiceStatus}
        <p class="hint" aria-live="polite">{serverVoiceStatus}</p>
      {/if}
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
      Playback rate: {settings.rates[settings.engine].toFixed(1)}×
      <input
        type="range"
        min="0.5"
        max="3"
        step="0.1"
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
    <div class="switch-row">
      <button
        type="button"
        class="switch"
        role="switch"
        aria-checked={settings.cacheDeviceAudio}
        aria-label="Cache on-device Phonon audio"
        onclick={() => updateSettings({ cacheDeviceAudio: !settings.cacheDeviceAudio })}
      ><span class="knob" aria-hidden="true"></span></button>
      <span>Cache on-device Phonon audio</span>
    </div>
    <p class="hint">
      Segments synthesized on this device (Phonon playback and on-device batch generation) are saved so jumping back
      to a sentence replays instantly instead of re-synthesizing, and interrupted batch generation can resume.
      Server-generated audio is not included. The oldest segments are evicted automatically once the cache fills.
    </p>
    <h3>Storage</h3>
    {#if storageTotalText}<p class="hint" aria-live="polite">{storageTotalText}</p>{/if}
    {#if storageLoading && !breakdown}
      <p class="hint">Measuring storage…</p>
    {:else}
      <div class="storage-rows">
        {#each storageRows as row (row.key)}
          <div class="storage-row">
            <div class="storage-main">
              <span class="storage-title">{row.title} — {formatBytes(row.bytes)}</span>
              <span class="storage-detail">{row.detail}</span>
            </div>
            {#if row.action}
              <button
                class="small"
                disabled={row.bytes === 0 || clearingKey !== ''}
                onclick={() => void clearStorageRow(row)}
              >{clearingKey === row.key ? 'Clearing…' : row.actionLabel}</button>
            {/if}
          </div>
        {/each}
      </div>
      <p class="hint">Per-item sizes and clears live in the playlist: expand an item’s audio button to see its batch audio and segment cache. Clearing a model cache only removes downloads — anything already loaded in memory keeps working until the page reloads.</p>
    {/if}
    <div class="btn-row">
      {#if confirmClear}
        <button class="small danger" onclick={async () => { confirmClear = false; await onClearAll(); }}>Confirm — delete all local data</button>
      {:else}
        <button class="small danger" onclick={() => { confirmClear = true; }}>Delete all local data…</button>
      {/if}
    </div>
  </section>
{/if}
