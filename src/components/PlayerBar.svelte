<script lang="ts">
  import { ChevronsLeft, ChevronsRight, ListMusic, Pause, Play, SkipBack, SkipForward, SlidersHorizontal } from 'lucide-svelte';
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

  // Smooth progress: interpolates within the current segment.
  const permille = $derived(dragging ? dragValue : Math.round(player.itemFraction * 1000));
  const elapsedSec = $derived(Math.max(0, player.itemTotalSec - player.itemRemainingSec));
  const engineLabel = $derived(
    settings.engine === 'speech' ? 'Device' : settings.engine === 'phonon' ? 'Phonon' : 'Batch',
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
      <ListMusic size={22} aria-hidden="true" />
      <span class="stacked">
        <span>Playlist</span>
        <span class="sub">{formatDuration(playlistRemainingSec)} left · {formatPercent(playlistFraction)}</span>
      </span>
    </button>

    <div class="transport">
      <button class="icon-btn" title="Previous item" onclick={() => void player.prevItem()} aria-label="Previous item">
        <SkipBack size={22} aria-hidden="true" />
      </button>
      <button class="icon-btn" title="Previous section" onclick={() => void player.prevSection()} aria-label="Previous section">
        <ChevronsLeft size={22} aria-hidden="true" />
      </button>
      <button
        class="play-btn"
        onclick={() => void player.toggle()}
        aria-label={player.status === 'playing' ? 'Pause' : 'Play'}
        title={player.status === 'playing' ? 'Pause' : 'Play'}
      >
        {#if player.status === 'playing'}
          <Pause size={26} aria-hidden="true" />
        {:else}
          <Play size={26} aria-hidden="true" />
        {/if}
      </button>
      <button class="icon-btn" title="Next section" onclick={() => void player.nextSection()} aria-label="Next section">
        <ChevronsRight size={22} aria-hidden="true" />
      </button>
      <button class="icon-btn" title="Next item" onclick={() => void player.nextItem()} aria-label="Next item">
        <SkipForward size={22} aria-hidden="true" />
      </button>
    </div>

    <button class="icon-btn" title="Voice and playback settings" onclick={onOpenSettings} aria-label="Voice and playback settings">
      <span class="stacked right">
        <span>{engineLabel}</span>
        <span class="sub">{formatDuration(elapsedSec)} / {formatDuration(player.itemTotalSec)} · {formatPercent(player.itemFraction)}</span>
      </span>
      <SlidersHorizontal size={20} aria-hidden="true" />
    </button>
  </div>
</footer>
