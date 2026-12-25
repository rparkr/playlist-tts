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
  let dragSegment = $state(0);

  // Char-weighted start position (permille) of every segment. Dragging and
  // keyboard navigation snap to these boundaries instead of wandering
  // through the interpolated fraction, so one step always means one
  // sentence. The resting thumb still follows `player.itemFraction`, which
  // only advances while audio is actually sounding (see player.svelte.ts).
  const segmentStarts = $derived.by(() => {
    const segs = player.segments;
    const total = segs.reduce((n, s) => n + s.spoken.length, 0);
    if (segs.length === 0 || total <= 0) return [] as number[];
    const starts: number[] = [];
    let acc = 0;
    for (const s of segs) {
      starts.push(Math.round((acc / total) * 1000));
      acc += s.spoken.length;
    }
    return starts;
  });

  const permille = $derived(dragging ? dragValue : Math.round(player.itemFraction * 1000));
  const elapsedSec = $derived(Math.max(0, player.itemTotalSec - player.itemRemainingSec));
  const engineLabel = $derived(
    settings.engine === 'speech' ? 'Device' : settings.engine === 'phonon' ? 'Phonon' : 'Batch',
  );
  const segmentCount = $derived(player.segments.length);
  const displaySegment = $derived(dragging ? dragSegment : player.segmentIndex);
  const seekAriaText = $derived(
    segmentCount > 0
      ? `Sentence ${Math.min(displaySegment + 1, segmentCount)} of ${segmentCount}`
      : undefined,
  );

  /** Position (array index) of the segment whose start is nearest `raw` permille. */
  function nearestSegment(raw: number): number {
    let best = 0;
    let bestDist = Infinity;
    segmentStarts.forEach((start, i) => {
      const dist = Math.abs(start - raw);
      if (dist < bestDist) { bestDist = dist; best = i; }
    });
    return best;
  }

  function onSeekInput(e: Event): void {
    dragging = true;
    dragSegment = nearestSegment(Number((e.target as HTMLInputElement).value));
    dragValue = segmentStarts[dragSegment] ?? 0;
  }

  function onSeekCommit(e: Event): void {
    const pos = dragging
      ? dragSegment
      : nearestSegment(Number((e.target as HTMLInputElement).value));
    dragging = false;
    const seg = player.segments[pos];
    if (seg) void player.seekToSegment(seg.index);
  }

  // Arrow keys step one sentence at a time (the native 1-permille step
  // could never cross into the next sentence with Right). Home/End jump
  // to the first/last sentence; PageUp/PageDown step ten.
  function onSeekKeydown(e: KeyboardEvent): void {
    const last = player.segments.length - 1;
    if (last < 0) return;
    let target: number | null = null;
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        target = player.segmentIndex + 1;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        target = player.segmentIndex - 1;
        break;
      case 'PageDown':
        target = player.segmentIndex + 10;
        break;
      case 'PageUp':
        target = player.segmentIndex - 10;
        break;
      case 'Home':
        target = 0;
        break;
      case 'End':
        target = last;
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
    dragging = false;
    const clamped = Math.min(last, Math.max(0, target));
    const seg = player.segments[clamped];
    if (seg) void player.seekToSegment(seg.index);
  }
</script>

<footer class="player-bar" aria-label="Playback controls">
  <input
    class="seek"
    type="range"
    min="0"
    max="1000"
    step="1"
    value={permille}
    disabled={segmentCount === 0}
    aria-label="Seek within item"
    aria-valuetext={seekAriaText}
    oninput={onSeekInput}
    onchange={onSeekCommit}
    onkeydown={onSeekKeydown}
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
