<script lang="ts">
  import { Info, Moon, Search, Sun, X } from 'lucide-svelte';
  import { onMount } from 'svelte';
  import AddSheet from './components/AddSheet.svelte';
  import Logo from './components/Logo.svelte';
  import PlayerBar from './components/PlayerBar.svelte';
  import PlaylistSheet from './components/PlaylistSheet.svelte';
  import Reader from './components/Reader.svelte';
  import SearchSheet from './components/SearchSheet.svelte';
  import SettingsSheet from './components/SettingsSheet.svelte';
  import {
    clearAllData,
    deleteItem as dbDeleteItem,
    deletePlaylist as dbDeletePlaylist,
    getItem,
    listAllItems,
    listPlaylists,
    listSegments,
    putItem,
    putPlaylist,
  } from './lib/db';
  import { estimateSeconds } from './lib/estimates';
  import { createItem, refetchArticleItem, renameItem } from './lib/ingest';
  import { player } from './lib/player.svelte';
  import { buildSearchIndex, type SearchIndex } from './lib/search';
  import { hasServer } from './lib/server';
  import { applyTheme, settings, updateSettings } from './lib/settings.svelte';
  import { newId, type Item, type Playlist, type Segment } from './lib/types';

  type Sheet = '' | 'playlist' | 'add' | 'settings' | 'search';
  interface Toast { id: number; msg: string; error: boolean }

  const WELCOME = `# Welcome to Playlist TTS

Tap any sentence in this article and playback starts from there. You can also pause, scroll somewhere else, and tap another sentence to jump straight to it.

## Adding things to listen to

Open the playlist from the bar at the bottom. There you can switch between playlists, rearrange items by dragging their handles, rename them, and manage pregenerated audio.

Use the Add button to fetch a web article by URL, upload a Markdown file or PDF, or paste text directly. PDFs are parsed on this device, including scanned ones.

## Voices and speed

Open Settings to choose the built-in device voice, the on-device Phonon voice, or pregenerated batch audio. Your voice and speed choices are remembered for each engine separately.

On Android, pregenerated batch audio keeps playing after the screen locks, which streaming voices cannot do.

## A note on code

Code blocks in articles are displayed in full, but when listening you only hear their comments and docstrings, never the raw syntax.

\`\`\`python
# This comment is what you would hear.
def greet(name):
    """Greet someone by name."""
    return f"Hello, {name}"
\`\`\`

That is the tour. Add something you want to hear, press play, and lock your phone.
`;

  let loading = $state(true);
  let playlists = $state<Playlist[]>([]);
  let allItems = $state<Item[]>([]);
  let activePlaylistId = $state(localStorage.getItem('ptts.activePlaylist') ?? '');
  let previewItemId = $state('');
  let currentSegments = $state<Segment[]>([]);
  let charCounts = $state<Record<string, number>>({});
  let searchIndex = $state<SearchIndex | null>(null);
  let sheet = $state<Sheet>('');
  let toasts = $state<Toast[]>([]);
  let articleFocusInfoOpen = $state(false);
  let refetchingArticleId = $state('');

  const activeItems = $derived(
    allItems.filter((i) => i.playlistId === activePlaylistId).sort((a, b) => a.order - b.order),
  );
  const activePlaylist = $derived(playlists.find((p) => p.id === activePlaylistId));
  const playerItem = $derived(allItems.find((i) => i.id === player.itemId) ?? null);
  const displayItem = $derived(playerItem ?? allItems.find((i) => i.id === previewItemId) ?? activeItems[0] ?? null);
  // Source link for the subtitle: full hostname (minus `www.`) so hosted
  // publications stay distinguishable (cameronrwolfe.substack.com, not substack.com).
  const sourceLink = $derived.by(() => {
    const raw = displayItem?.sourceUrl?.trim() ?? '';
    if (!raw) return null;
    try {
      const u = new URL(raw);
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return null;
      return { href: u.href, label: u.hostname.replace(/^www\./i, '') };
    } catch {
      return null;
    }
  });

  // Per-article focus toggle is only offered when this URL article can be
  // re-fetched through the companion server. Legacy items without a stored
  // mode are assumed to have been fetched focused.
  const canRefetchArticleFocus = $derived(
    !!displayItem && displayItem.sourceType === 'url' && !!displayItem.sourceUrl?.trim() && hasServer(),
  );
  const displayArticleFocus = $derived(displayItem?.articleFocus ?? true);

  const playlistRemainingSec = $derived.by(() => {
    let total = 0;
    for (const item of activeItems) {
      const chars = charCounts[item.id] ?? 0;
      if (item.id === player.itemId && item.playlistId === activePlaylistId) total += player.itemRemainingSec;
      else total += estimateSeconds(chars, player.cps, settings.rates[settings.engine]);
    }
    return total;
  });
  const playlistFraction = $derived.by(() => {
    if (!activeItems.length) return 0;
    const total = activeItems.reduce(
      (n, i) => n + estimateSeconds(charCounts[i.id] ?? 0, player.cps, settings.rates[settings.engine]),
      0,
    );
    return total > 0 ? Math.min(1, Math.max(0, 1 - playlistRemainingSec / total)) : 0;
  });

  function toast(msg: string, isError = false): void {
    const id = Date.now() + Math.random();
    toasts = [...toasts.slice(-2), { id, msg, error: isError }];
    setTimeout(() => { toasts = toasts.filter((t) => t.id !== id); }, 6000);
  }

  async function refreshLibrary(): Promise<void> {
    playlists = await listPlaylists();
    allItems = await listAllItems();
    const counts: Record<string, number> = {};
    await Promise.all(allItems.map(async (item) => {
      const segs = await listSegments(item.id);
      counts[item.id] = segs.reduce((n, s) => n + s.spoken.length, 0);
    }));
    charCounts = counts;
    const titles = new Map(playlists.map((p) => [p.id, p.title]));
    searchIndex = buildSearchIndex(allItems.map((item) => ({
      item,
      playlistTitle: titles.get(item.playlistId) ?? '',
    })));
  }

  async function seedIfEmpty(): Promise<void> {
    if (playlists.length > 0) return;
    const now = Date.now();
    const playlist: Playlist = { id: newId('pl_'), title: 'Getting started', createdAt: now, updatedAt: now };
    await putPlaylist(playlist);
    await createItem({
      playlistId: playlist.id,
      markdown: WELCOME,
      sourceType: 'paste',
      title: 'Welcome to Playlist TTS',
    });
    activePlaylistId = playlist.id;
  }

  async function openItemUI(item: Item, autoplay = false): Promise<void> {
    activePlaylistId = item.playlistId;
    previewItemId = item.id;
    await player.openItem(item.playlistId, item.id, { autoplay });
    player.setCurrentItemTitle(item.title);
  }

  async function selectPlaylist(id: string): Promise<void> {
    activePlaylistId = id;
    const first = allItems.filter((i) => i.playlistId === id).sort((a, b) => a.order - b.order)[0];
    if (first) {
      previewItemId = first.id;
      if (player.playlistId !== id) await player.openItem(id, first.id, { autoplay: false });
    } else {
      player.clear();
      player.playlistId = id;
      previewItemId = '';
    }
  }

  async function createPlaylist(title: string): Promise<void> {
    const now = Date.now();
    const p: Playlist = { id: newId('pl_'), title, createdAt: now, updatedAt: now };
    await putPlaylist(p);
    await refreshLibrary();
    await selectPlaylist(p.id);
    toast(`Created playlist “${title}”.`);
  }

  async function handleRenamePlaylist(playlist: Playlist, title: string): Promise<void> {
    await putPlaylist({ ...playlist, title, updatedAt: Date.now() });
    await refreshLibrary();
    toast(`Renamed playlist to “${title}”.`);
  }

  async function handleDeletePlaylist(playlist: Playlist): Promise<void> {
    if (playlists.length <= 1) {
      toast('Keep at least one playlist — create another one first, then delete this one.', true);
      return;
    }
    const wasActive = playlist.id === activePlaylistId;
    const wasPlaying = player.playlistId === playlist.id;
    if (wasPlaying) player.clear();
    await dbDeletePlaylist(playlist.id);
    await refreshLibrary();
    if (!allItems.find((i) => i.id === previewItemId)) previewItemId = '';
    if (wasActive) {
      const next = playlists[0];
      if (next) await selectPlaylist(next.id);
      else { activePlaylistId = ''; player.clear(); }
    } else if (wasPlaying) {
      // Player's playlist vanished under it; reload the active one paused.
      const first = allItems.filter((i) => i.playlistId === activePlaylistId).sort((a, b) => a.order - b.order)[0];
      if (first) {
        previewItemId = first.id;
        await player.openItem(first.playlistId, first.id, { autoplay: false });
      }
    }
    toast(`Deleted playlist “${playlist.title}”.`);
  }

  async function handleRename(item: Item, title: string): Promise<void> {
    await renameItem(item, title);
    await refreshLibrary();
    if (item.id === player.itemId) player.setCurrentItemTitle(title);
    toast('Renamed.');
  }

  async function handleArticleFocusToggle(item: Item, focused: boolean): Promise<void> {
    if (refetchingArticleId) return;
    const wasPlayerItem = player.itemId === item.id;
    if (wasPlayerItem && player.status === 'playing') player.pause();
    refetchingArticleId = item.id;
    try {
      const updated = await refetchArticleItem(item, focused);
      await refreshLibrary();
      if (wasPlayerItem) {
        await player.openItem(updated.playlistId, updated.id, { segmentIndex: 0, autoplay: false });
      }
      if (displayItem?.id === updated.id) {
        currentSegments = await listSegments(updated.id);
      }
      toast(focused
        ? 'Article re-fetched with focus. Playback position reset to the start.'
        : 'Article re-fetched without focus (light cleanup). Playback position reset to the start.');
    } catch (e) {
      toast(`Could not re-fetch article — the original is unchanged. ${e instanceof Error ? e.message : String(e)}`, true);
    } finally {
      refetchingArticleId = '';
    }
  }

  async function handleDelete(item: Item): Promise<void> {
    if (item.id === player.itemId) player.clear();
    await dbDeleteItem(item.id);
    await refreshLibrary();
    const first = allItems.find((i) => i.playlistId === item.playlistId);
    if (first && !player.itemId) {
      previewItemId = first.id;
      await player.openItem(first.playlistId, first.id, { autoplay: false });
    }
    toast(`Deleted “${item.title}”.`);
  }

  async function handleReorder(items: Item[]): Promise<void> {
    const updated = items.map((item, i) => ({ ...item, order: i + 1 }));
    await Promise.all(updated.map((i) => putItem(i)));
    allItems = [...allItems.filter((i) => i.playlistId !== activePlaylistId), ...updated];
  }

  async function handleAdded(item: Item): Promise<void> {
    sheet = '';
    await refreshLibrary();
    await openItemUI(item, false);
  }

  async function handleTapSegment(index: number): Promise<void> {
    const item = displayItem;
    if (!item) return;
    if (item.id !== player.itemId) {
      previewItemId = item.id;
      await player.openItem(item.playlistId, item.id, { segmentIndex: index, autoplay: true });
      player.setCurrentItemTitle(item.title);
    } else {
      await player.seekToSegment(index, true);
    }
  }

  async function handleSearchJump(playlistId: string, itemId: string): Promise<void> {
    sheet = '';
    const item = await getItem(itemId);
    if (!item) return;
    activePlaylistId = playlistId;
    await openItemUI(item, false);
  }

  async function handleClearAll(): Promise<void> {
    player.clear();
    await clearAllData();
    localStorage.removeItem('ptts.player.v1');
    localStorage.removeItem('ptts.activePlaylist');
    location.reload();
  }

  // The focus info popover belongs to one article; close it on navigation.
  $effect(() => {
    void displayItem?.id;
    articleFocusInfoOpen = false;
  });

  // Load segments for whichever item the reader is showing.
  $effect(() => {
    const itemId = displayItem?.id ?? '';
    if (!itemId) { currentSegments = []; return; }
    void (async () => {
      const segs = await listSegments(itemId);
      if (displayItem?.id === itemId) currentSegments = segs;
    })();
  });

  $effect(() => {
    if (activePlaylistId) localStorage.setItem('ptts.activePlaylist', activePlaylistId);
  });

  $effect(() => {
    const t = playerItem?.title;
    if (t && player.itemId) player.setCurrentItemTitle(t);
  });

  onMount(() => {
    applyTheme();
    player.initMediaSession();
    player.onError = (m) => toast(m, true);

    const save = () => player.saveState();
    document.addEventListener('visibilitychange', save);
    window.addEventListener('beforeunload', save);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && articleFocusInfoOpen) {
        articleFocusInfoOpen = false;
        return;
      }
      const target = e.target as HTMLElement | null;
      const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      if (typing) return;
      if (e.code === 'Space' || e.key === 'k') {
        e.preventDefault();
        void player.toggle();
      }
    };
    window.addEventListener('keydown', onKey);

    void (async () => {
      try {
        playlists = await listPlaylists();
        await seedIfEmpty();
        await refreshLibrary();
        if (!playlists.find((p) => p.id === activePlaylistId)) {
          activePlaylistId = playlists[0]?.id ?? '';
        }
        const restored = await player.restore();
        if (restored) {
          activePlaylistId = player.playlistId;
          previewItemId = player.itemId;
          const it = allItems.find((i) => i.id === player.itemId);
          if (it) player.setCurrentItemTitle(it.title);
        } else {
          const first = allItems.find((i) => i.playlistId === activePlaylistId);
          if (first) {
            previewItemId = first.id;
            await player.openItem(first.playlistId, first.id, { autoplay: false });
          }
        }
      } catch (e) {
        toast(`Could not load your library: ${e instanceof Error ? e.message : String(e)}`, true);
      } finally {
        loading = false;
      }
    })();

    return () => {
      document.removeEventListener('visibilitychange', save);
      window.removeEventListener('beforeunload', save);
      window.removeEventListener('keydown', onKey);
    };
  });
</script>

<div class="app">
  <header class="topbar">
    <button
      class="icon-btn logo-btn"
      title="Open playlist"
      aria-label="Open playlist"
      onclick={() => { sheet = 'playlist'; }}
    >
      <Logo size={34} />
    </button>
    <div class="title-block">
      <h1 class="app-title">{displayItem?.title ?? 'Playlist TTS'}</h1>
      <div class="subtitle">
        {activePlaylist?.title ?? 'No playlist selected'}
        {#if sourceLink}
          <a
            class="linklike source-link"
            href={sourceLink.href}
            target="_blank"
            rel="noopener noreferrer"
            title={sourceLink.href}
            aria-label={`Source: ${sourceLink.href}`}
          >{sourceLink.label}</a>
        {/if}
      </div>
      {#if canRefetchArticleFocus && displayItem}
        {@const focusItem = displayItem}
        <div class="article-focus-row">
          <label class="article-focus-switch">
            <input
              type="checkbox"
              checked={displayArticleFocus}
              disabled={refetchingArticleId === focusItem.id}
              aria-label="Article focus"
              onchange={(e) => void handleArticleFocusToggle(focusItem, (e.currentTarget as HTMLInputElement).checked)}
            />
            <span>Article focus</span>
          </label>
          <button
            class="focus-info-btn"
            type="button"
            aria-label="About article focus"
            aria-expanded={articleFocusInfoOpen}
            onclick={() => { articleFocusInfoOpen = !articleFocusInfoOpen; }}
          ><Info size={14} aria-hidden="true" /></button>
          {#if refetchingArticleId === focusItem.id}
            <span class="refetch-status" aria-live="polite">Re-fetching…</span>
          {/if}
        </div>
      {/if}
    </div>
    {#if canRefetchArticleFocus && articleFocusInfoOpen}
      <button
        class="article-focus-backdrop"
        type="button"
        aria-label="Close article focus info"
        onclick={() => { articleFocusInfoOpen = false; }}
      ></button>
      <div class="article-focus-info" role="dialog" aria-label="About article focus">
        <button
          class="icon-btn focus-info-close"
          type="button"
          aria-label="Close article focus info"
          onclick={() => { articleFocusInfoOpen = false; }}
        ><X size={16} aria-hidden="true" /></button>
        <p><strong>On:</strong> the server uses readability to strip navigation, ads, sidebars, and other page chrome before converting the article to Markdown.</p>
        <p><strong>Off:</strong> the server keeps the whole page instead of picking one main article — but still removes obvious clutter that is never meant to be read aloud (scripts, styles, navigation, ads, footers, cookie banners). Content readability might remove is kept.</p>
        <p>Switching re-fetches this article and replaces its text. Playback position resets, and any pregenerated audio for it is discarded.</p>
      </div>
    {/if}
    <div class="top-actions">
      <button class="icon-btn" title="Search" onclick={() => { sheet = 'search'; }} aria-label="Search">
        <Search size={20} aria-hidden="true" />
      </button>
      <button
        class="icon-btn"
        title={settings.theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
        onclick={() => updateSettings({ theme: settings.theme === 'dark' ? 'light' : 'dark' })}
        aria-label="Toggle theme"
      >
        {#if settings.theme === 'dark'}
          <Sun size={20} aria-hidden="true" />
        {:else}
          <Moon size={20} aria-hidden="true" />
        {/if}
      </button>
    </div>
  </header>

  <main class="main">
    {#if loading}
      <p class="loading">Loading your library…</p>
    {:else}
      <Reader
        item={displayItem}
        segments={currentSegments}
        activeIndex={player.itemId === displayItem?.id ? player.segmentIndex : -1}
        playing={player.status === 'playing'}
        onTapSegment={(i) => void handleTapSegment(i)}
        onAdd={() => { sheet = 'add'; }}
      />
    {/if}
  </main>

  <PlayerBar
    playlistRemainingSec={playlistRemainingSec}
    playlistFraction={playlistFraction}
    onOpenPlaylist={() => { sheet = 'playlist'; }}
    onOpenSettings={() => { sheet = 'settings'; }}
  />

  <PlaylistSheet
    open={sheet === 'playlist'}
    {playlists}
    {activePlaylistId}
    items={activeItems}
    {charCounts}
    activeItemId={player.itemId}
    {playlistRemainingSec}
    {playlistFraction}
    onClose={() => { sheet = ''; }}
    onSelectPlaylist={(id) => void selectPlaylist(id)}
    onCreatePlaylist={createPlaylist}
    onRenamePlaylist={(playlist, title) => void handleRenamePlaylist(playlist, title)}
    onDeletePlaylist={(playlist) => void handleDeletePlaylist(playlist)}
    onOpenItem={(item) => { sheet = ''; void openItemUI(item, false); }}
    onRename={(item, title) => void handleRename(item, title)}
    onDelete={(item) => void handleDelete(item)}
    onReorder={(items) => void handleReorder(items)}
    onAddItem={() => { sheet = 'add'; }}
    onToast={toast}
  />

  <AddSheet
    open={sheet === 'add'}
    playlistId={activePlaylistId}
    onClose={() => { sheet = ''; }}
    onAdded={(item) => void handleAdded(item)}
    onToast={toast}
  />

  <SettingsSheet
    open={sheet === 'settings'}
    onClose={() => { sheet = ''; }}
    onToast={toast}
    onClearAll={handleClearAll}
  />

  <SearchSheet
    open={sheet === 'search'}
    index={searchIndex}
    onClose={() => { sheet = ''; }}
    onJump={(pl, item) => void handleSearchJump(pl, item)}
  />

  <div class="toasts" aria-live="polite">
    {#each toasts as t (t.id)}
      <div class="toast" class:error={t.error}>{t.msg}</div>
    {/each}
  </div>
</div>
