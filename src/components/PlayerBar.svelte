<script lang="ts">
  import { player } from '../lib/player.svelte';
  import { settings } from '../lib/settings.svelte';
  import { formatDuration, formatPercent } from '../lib/estimates';

  interface Props {
    playlistRemainingSec: number;
    playlistFraction: number;
    onOpenPlaylist: () => void;
    onOpenSettings: () => void;
  }
  let { playlistRemainingSec, playlistFraction, onOpenPlaylist, onOpenSettings }: Props = $props();

  let dragging = $state(false);
  let dragValue = $state(0);

  const permille = $derived(dragging ? dragValue : Math.round(player.itemFraction * 1000));
  const elapsedSec = $derived(Math.max(0, player.itemTotalSec - player.itemRemainingSec));
  const engineLabel = $derived(
    settings.engine === 'speech' ? 'Device voice' : settings.engine === 'phonon' ? 'Phonon' : 'Batch audio',
  );

  function onSeekInput(e: Event): void {
    dragging = true;
    dragValue = Number((e.target as HTMLInputElement).value);
  }
  function onSeekCommit(e: Event): void {
    const v = Number((e.target as HTMLInputElement).value) / 1000;
    dragging = false;
    void player.seekToFraction(v);
  }
</script>

<footer class="player-bar" aria-label="Playback controls">
  <input
    class="seek"
    type="range"
    min="0"
    max="1000"
    value={permille}
    aria-label="Seek within item"
    oninput={onSeekInput}
    onchange={onSeekCommit}
  />
  <div class="row">
    <button class="icon-btn" title="Playlist" onclick={onOpenPlaylist} aria-label="Open playlist">
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path d="M4 6h16M4 12h16M4 18h10" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/>
        <path d="M18 16.5v5l4-2.5z" fill="currentColor"/>
      </svg>
      <span class="stacked">
        <span>Playlist</span>
        <span class="sub">{formatDuration(playlistRemainingSec)} left · {formatPercent(playlistFraction)}</span>
      </span>
    </button>

    <div class="transport">
      <button class="icon-btn" title="Previous item" onclick={() => void player.prevItem()} aria-label="Previous item">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M6 5h2v14H6zM20 5v14L9 12z" fill="currentColor"/></svg>
      </button>
      <button class="icon-btn" title="Previous section" onclick={() => void player.prevSection()} aria-label="Previous section">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M5 5h2v14H5zM19 5l-9 7 9 7z" fill="currentColor"/><path d="M13 5v14l-5-7z" fill="currentColor" opacity=".55" transform="translate(-1.5 0)"/></svg>
      </button>
      <button
        class="play-btn"
        onclick={() => void player.toggle()}
        aria-label={player.status === 'playing' ? 'Pause' : 'Play'}
        title={player.status === 'playing' ? 'Pause' : 'Play'}
      >
        {#if player.status === 'playing'}
          <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>
        {:else}
          <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>
        {/if}
      </button>
      <button class="icon-btn" title="Next section" onclick={() => void player.nextSection()} aria-label="Next section">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M17 5h2v14h-2zM4 5v14l9-7z" fill="currentColor"/><path d="M11 5v14l5-7z" fill="currentColor" opacity=".55" transform="translate(1.5 0)"/></svg>
      </button>
      <button class="icon-btn" title="Next item" onclick={() => void player.nextItem()} aria-label="Next item">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M16 5h2v14h-2zM4 5v14l11-7z" fill="currentColor"/></svg>
      </button>
    </div>

    <button class="icon-btn" title="Voice and playback settings" onclick={onOpenSettings} aria-label="Voice and playback settings">
      <span class="stacked right">
        <span>{engineLabel}</span>
        <span class="sub">{formatDuration(elapsedSec)} / {formatDuration(player.itemTotalSec)} · {formatPercent(player.itemFraction)}</span>
      </span>
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <path d="M4 8h10M18 8h2M4 16h4M12 16h8" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/>
        <circle cx="16" cy="8" r="2.2" fill="currentColor"/>
        <circle cx="10" cy="16" r="2.2" fill="currentColor"/>
      </svg>
    </button>
  </div>
</footer>
