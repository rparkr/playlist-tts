<script lang="ts">
  import { AudioLines, GripVertical, Pencil, Plus, Trash2, X } from 'lucide-svelte';
  import Sortable from 'sortablejs';
  import { onDestroy, tick } from 'svelte';
  import { estimateGenerationEtaMs, estimateSeconds, formatDuration, formatPercent, type GenerationSample } from '../lib/estimates';
  import { listAudioItemIds } from '../lib/db';
  import {
    clearSegmentAudioForItem, formatBytes, getItemStorageUsage, type ItemStorageUsage,
  } from '../lib/storage';
  import { player } from '../lib/player.svelte';
  import { hasServer } from '../lib/server';
  import { settings, updateSettings } from '../lib/settings.svelte';
  import type { Item, Playlist } from '../lib/types';

  interface Props {
    open: boolean;
    playlists: Playlist[];
    activePlaylistId: string;
    items: Item[];
    charCounts: Record<string, number>;
    activeItemId: string;
    playlistRemainingSec: number;
    playlistFraction: number;
    onClose: () => void;
    onSelectPlaylist: (id: string) => void;
    onCreatePlaylist: (title: string) => Promise<void>;
    onRenamePlaylist: (playlist: Playlist, title: string) => void;
    onDeletePlaylist: (playlist: Playlist) => void;
    onOpenItem: (item: Item) => void;
    onRename: (item: Item, title: string) => void;
    onDelete: (item: Item) => void;
    onReorder: (items: Item[]) => void;
    onAddItem: () => void;
    onToast: (msg: string, isError?: boolean) => void;
  }

  let {
    open, playlists, activePlaylistId, items, charCounts, activeItemId,
    playlistRemainingSec, playlistFraction, onClose, onSelectPlaylist,
    onCreatePlaylist, onRenamePlaylist, onDeletePlaylist, onOpenItem, onRename, onDelete,
    onReorder, onAddItem, onToast,
  }: Props = $props();

  let listEl = $state<HTMLElement | null>(null);
  let sortable: Sortable | null = null;
  let editingId = $state('');
  let editDraft = $state('');
  let confirmingDeleteId = $state('');
  let audioForId = $state('');
  let audioItemIds = $state<Set<string>>(new Set());
  /** Per-item storage (batch audio / segment cache / text / cached images), loaded while open. */
  let storageByItem = $state<Map<string, ItemStorageUsage>>(new Map());
  let genMsg = $state<Record<string, string>>({});
  // Timed progress samples per generating item, feeding the ETA estimate.
  const genSamples = new Map<string, GenerationSample[]>();
  let newPlaylistTitle = $state('');
  let showNewPlaylist = $state(false);
  let newPlaylistInputEl = $state<HTMLInputElement | null>(null);
  let editingPlaylistId = $state('');
  let playlistEditDraft = $state('');
  let playlistRenameInputEl = $state<HTMLInputElement | null>(null);
  let confirmingDeletePlaylistId = $state('');

  $effect(() => {
    if (open && listEl) {
      sortable?.destroy();
      sortable = Sortable.create(listEl, {
        handle: '.drag-handle',
        animation: 160,
        delay: 60,
        delayOnTouchOnly: true,
        onEnd: (evt) => {
          const old = evt.oldIndex;
          const neu = evt.newIndex;
          if (old === undefined || neu === undefined || old === neu) return;
          const next = [...items];
          const [moved] = next.splice(old, 1);
          if (!moved) return;
          next.splice(neu, 0, moved);
          onReorder(next);
        },
      });
    }
    return () => { sortable?.destroy(); sortable = null; };
  });

  $effect(() => {
    if (open) void listAudioItemIds().then((ids) => { audioItemIds = new Set(ids); });
  });

  /** Reload per-item storage sizes (sizes are best-effort; failures just hide them). */
  async function refreshStorage(): Promise<void> {
    try {
      storageByItem = await getItemStorageUsage(items);
    } catch { /* storage sizes are informational */ }
  }

  $effect(() => {
    if (open) void refreshStorage();
  });

  // Keep keyboard focus in the inline editors so Enter confirms and
  // Escape cancels without hunting for the field first.
  $effect(() => {
    if (showNewPlaylist && newPlaylistInputEl) {
      void tick().then(() => newPlaylistInputEl?.focus());
    }
  });
  $effect(() => {
    if (editingPlaylistId && playlistRenameInputEl) {
      void tick().then(() => playlistRenameInputEl?.focus());
    }
  });

  onDestroy(() => sortable?.destroy());

  function estSec(item: Item): number {
    return estimateSeconds(charCounts[item.id] ?? 0, player.cps, settings.rates[settings.engine]);
  }

  function startRename(item: Item): void {
    editingId = item.id;
    editDraft = item.title;
  }
  function commitRename(item: Item): void {
    // Enter commits, then removing the input fires blur — without this guard
    // the blur re-commits against the still-stale title (parent refresh is
    // async), showing the "Renamed." toast twice. Escape relies on it too.
    if (editingId !== item.id) return;
    const t = editDraft.trim();
    editingId = '';
    editDraft = '';
    if (t && t !== item.title) onRename(item, t);
  }

  async function generate(item: Item, mode: 'server' | 'client'): Promise<void> {
    genMsg = { ...genMsg, [item.id]: mode === 'server' ? 'Generating on server…' : 'Generating on this device…' };
    genSamples.set(item.id, []);
    try {
      await player.generateAudio(item.id, mode, (progress) => {
        const samples = genSamples.get(item.id) ?? [];
        samples.push({ atMs: Date.now(), charsDone: progress.charsDone });
        // Keep only the recent window the ETA is timed over (plus headroom).
        if (samples.length > 100) samples.splice(0, samples.length - 100);
        genSamples.set(item.id, samples);
        const etaMs = estimateGenerationEtaMs(samples, progress.totalChars);
        const eta = etaMs !== null && etaMs > 0 ? ` (~${formatDuration(Math.max(1, Math.ceil(etaMs / 1000)))} left)` : '';
        genMsg = { ...genMsg, [item.id]: `Generating… ${progress.done}/${progress.total} segments${eta}` };
      });
      audioItemIds = new Set([...audioItemIds, item.id]);
      await refreshStorage();
      onToast(`Audio ready for “${item.title}”. Switch the engine to Batch audio to use it.`);
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      genSamples.delete(item.id);
      const next = { ...genMsg };
      delete next[item.id];
      genMsg = next;
    }
  }

  async function removeAudio(item: Item): Promise<void> {
    await player.removeAudio(item.id);
    const s = new Set(audioItemIds);
    s.delete(item.id);
    audioItemIds = s;
    await refreshStorage();
    onToast('Pregenerated audio deleted.');
  }

  async function clearItemSegmentCache(item: Item): Promise<void> {
    try {
      await clearSegmentAudioForItem(item.id);
      await refreshStorage();
      onToast(`Segment cache cleared for “${item.title}”.`);
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e), true);
    }
  }

  async function createPlaylist(): Promise<void> {
    const t = newPlaylistTitle.trim();
    if (!t) return;
    await onCreatePlaylist(t);
    newPlaylistTitle = '';
    showNewPlaylist = false;
  }

  /** Abandon the half-typed new playlist (Escape key or Cancel button). */
  function cancelNewPlaylist(): void {
    showNewPlaylist = false;
    newPlaylistTitle = '';
  }

  function startRenamePlaylist(playlist: Playlist): void {
    confirmingDeletePlaylistId = '';
    editingPlaylistId = playlist.id;
    playlistEditDraft = playlist.title;
  }

  function cancelRenamePlaylist(): void {
    editingPlaylistId = '';
    playlistEditDraft = '';
  }

  function commitRenamePlaylist(playlist: Playlist): void {
    // Escape clears `editingPlaylistId` first; a blur racing that cancel
    // must not resurrect the edit as a commit.
    if (editingPlaylistId !== playlist.id) return;
    const t = playlistEditDraft.trim();
    editingPlaylistId = '';
    playlistEditDraft = '';
    if (t && t !== playlist.title) onRenamePlaylist(playlist, t);
  }

  function deletePlaylist(playlist: Playlist): void {
    confirmingDeletePlaylistId = '';
    onDeletePlaylist(playlist);
  }
</script>

{#if open}
  <div class="backdrop" onclick={onClose} role="presentation"></div>
  <section class="sheet" aria-label="Playlist">
    <header class="sheet-head">
      <h2>Playlist</h2>
      <button class="icon-btn" onclick={onClose} aria-label="Close playlist"><X size={20} aria-hidden="true" /></button>
    </header>

    <div class="chips" role="tablist" aria-label="Playlists">
      {#each playlists as p (p.id)}
        {#if editingPlaylistId === p.id}
          <span class="new-playlist playlist-rename">
            <input
              bind:this={playlistRenameInputEl}
              bind:value={playlistEditDraft}
              placeholder="Playlist name"
              aria-label="Playlist name"
              onkeydown={(e) => {
                if (e.key === 'Enter') commitRenamePlaylist(p);
                else if (e.key === 'Escape') cancelRenamePlaylist();
              }}
              onblur={() => commitRenamePlaylist(p)}
            />
            <button class="small primary" onclick={() => commitRenamePlaylist(p)}>Rename</button>
          </span>
        {:else}
          <span class="chip-wrap" class:selected={p.id === activePlaylistId}>
            <button
              class="chip-main"
              onclick={() => onSelectPlaylist(p.id)}
              role="tab"
              aria-selected={p.id === activePlaylistId}
            >{p.title}</button>
            <button
              class="mini chip-icon"
              title="Rename playlist"
              aria-label={`Rename playlist ${p.title}`}
              onclick={() => startRenamePlaylist(p)}
            ><Pencil size={13} aria-hidden="true" /></button>
            {#if confirmingDeletePlaylistId === p.id}
              <button class="mini danger-wide" onclick={() => deletePlaylist(p)}>Confirm delete</button>
              <button class="mini" onclick={() => { confirmingDeletePlaylistId = ''; }}>Cancel</button>
            {:else}
              <button
                class="mini chip-icon"
                title={playlists.length > 1 ? 'Delete playlist' : 'Create another playlist before deleting this one'}
                aria-label={`Delete playlist ${p.title}`}
                disabled={playlists.length <= 1}
                onclick={() => { confirmingDeletePlaylistId = p.id; }}
              ><Trash2 size={13} aria-hidden="true" /></button>
            {/if}
          </span>
        {/if}
      {/each}
      {#if showNewPlaylist}
        <span class="new-playlist">
          <input
            bind:this={newPlaylistInputEl}
            bind:value={newPlaylistTitle}
            placeholder="Playlist name"
            aria-label="New playlist name"
            onkeydown={(e) => {
              if (e.key === 'Enter') void createPlaylist();
              else if (e.key === 'Escape') cancelNewPlaylist();
            }}
          />
          <button class="small primary" onclick={() => void createPlaylist()}>Create</button>
          <button class="small" onclick={() => cancelNewPlaylist()}>Cancel</button>
        </span>
      {:else}
        <button class="chip dashed" onclick={() => { showNewPlaylist = true; }}>+ New</button>
      {/if}
    </div>

    <div class="totals" aria-live="polite">
      <span>{formatDuration(playlistRemainingSec)} left in playlist</span>
      <span>{formatPercent(playlistFraction)} listened</span>
    </div>

    <div class="item-list" bind:this={listEl}>
      {#each items as item (item.id)}
        <div class="row-item" class:active={item.id === activeItemId}>
          <span class="drag-handle" title="Drag to reorder" aria-hidden="true"><GripVertical size={19} /></span>
          <div class="main">
            {#if editingId === item.id}
              <input
                class="rename"
                bind:value={editDraft}
                onkeydown={(e) => { if (e.key === 'Enter') commitRename(item); if (e.key === 'Escape') editingId = ''; }}
                onblur={() => commitRename(item)}
              />
            {:else}
              <button class="title" onclick={() => onOpenItem(item)}>
                {#if item.id === activeItemId && player.status === 'playing'}
                  <span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>
                {/if}
                {item.title}
              </button>
            {/if}
            <div class="meta">
              <span>{formatDuration(estSec(item))}</span>
              {#if item.id === activeItemId}
                <span>· {formatDuration(player.itemRemainingSec)} left ({formatPercent(player.itemFraction)})</span>
              {/if}
              {#if audioItemIds.has(item.id)}
                <span class="badge">audio ready{#if storageByItem.get(item.id)?.batchAudio} · {formatBytes(storageByItem.get(item.id)!.batchAudio!.bytes)} {storageByItem.get(item.id)!.batchAudio!.formatLabel}{/if}</span>
              {/if}
              {#if (storageByItem.get(item.id)?.segmentAudio.entries ?? 0) > 0}
                <span>{formatBytes(storageByItem.get(item.id)!.segmentAudio.bytes)} segment cache</span>
              {/if}
              {#if genMsg[item.id]}<span class="gen">{genMsg[item.id]}</span>{/if}
            </div>
            {#if audioForId === item.id}
              {@const st = storageByItem.get(item.id)}
              <div class="audio-actions">
                {#if st && (st.batchAudio || st.segmentAudio.entries > 0 || st.imageBytes > 0)}
                  <p class="hint storage-detail">
                    {#if st.batchAudio}Batch audio {formatBytes(st.batchAudio.bytes)} ({st.batchAudio.formatLabel}){/if}
                    {#if st.batchAudio && st.segmentAudio.entries > 0} · {/if}
                    {#if st.segmentAudio.entries > 0}Segment cache {formatBytes(st.segmentAudio.bytes)} ({st.segmentAudio.entries} segment{st.segmentAudio.entries === 1 ? '' : 's'}){/if}
                    {#if (st.batchAudio || st.segmentAudio.entries > 0) && st.imageBytes > 0} · {/if}
                    {#if st.imageBytes > 0}Cached images {formatBytes(st.imageBytes)} ({st.imageEntries}){/if}
                    {#if st.textBytes > 0} · Text {formatBytes(st.textBytes)}{/if}
                  </p>
                {/if}
                <button
                  class="small"
                  disabled={!hasServer()}
                  title={hasServer() ? 'Batch-generate with the server (ptts → WebM)' : 'Configure a server in Settings to use this'}
                  onclick={() => void generate(item, 'server')}
                >Generate on server</button>
                <button class="small" onclick={() => void generate(item, 'client')}>Generate on this device</button>
                {#if audioItemIds.has(item.id)}
                  <button
                    class="small primary"
                    onclick={() => { updateSettings({ engine: 'batch' }); void player.applySettingsChanged(); onToast('Batch audio engine selected.'); }}
                  >Play batch audio</button>
                  <button class="small danger" onclick={() => void removeAudio(item)}>Delete audio</button>
                {/if}
                {#if (st?.segmentAudio.entries ?? 0) > 0}
                  <button class="small" onclick={() => void clearItemSegmentCache(item)}>Clear segment cache</button>
                {/if}
              </div>
            {/if}
          </div>
          <div class="row-btns">
            <button class="mini" title="Pregenerated audio" onclick={() => { audioForId = audioForId === item.id ? '' : item.id; }} aria-label="Pregenerated audio options"><AudioLines size={15} aria-hidden="true" /></button>
            <button class="mini" title="Rename" onclick={() => startRename(item)} aria-label="Rename item"><Pencil size={15} aria-hidden="true" /></button>
            {#if confirmingDeleteId === item.id}
              <button class="mini danger-wide" onclick={() => { confirmingDeleteId = ''; onDelete(item); }}>Confirm delete</button>
              <button class="mini" onclick={() => { confirmingDeleteId = ''; }}>Cancel</button>
            {:else}
              <button class="mini" title="Delete item" onclick={() => { confirmingDeleteId = item.id; }} aria-label="Delete item">
                <Trash2 size={15} aria-hidden="true" />
              </button>
            {/if}
          </div>
        </div>
      {:else}
        <p class="hint">This playlist is empty. Add an article, PDF, or paste text.</p>
      {/each}
    </div>

    <footer class="sheet-foot">
      <button class="primary add-item" onclick={onAddItem}><Plus size={18} aria-hidden="true" /> Add item</button>
    </footer>
  </section>
{/if}
