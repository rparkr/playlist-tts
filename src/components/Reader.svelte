<script lang="ts">
  import { tick } from 'svelte';
  import { annotateSentences, renderBlocks } from '../lib/markdown';
  import type { Item, Segment } from '../lib/types';

  interface Props {
    item: Item | null;
    segments: Segment[];
    activeIndex: number;
    playing: boolean;
    onTapSegment: (index: number) => void;
    onAdd: () => void;
  }

  let { item, segments, activeIndex, playing, onTapSegment, onAdd }: Props = $props();

  let scrollEl = $state<HTMLElement | null>(null);
  let articleEl = $state<HTMLElement | null>(null);
  let autoScrollPaused = $state(false);
  let programmaticScroll = false;
  let lastAnnotatedKey = '';

  const rendered = $derived(
    item ? renderBlocks(item.markdown, item.sourceUrl) : { html: '', blocks: [] },
  );

  // Annotate sentence spans after each render of a new item's HTML.
  $effect(() => {
    const segs = segments;
    const it = item;
    const html = rendered.html;
    if (!it || !articleEl) return;
    // Segments still belong to the previous item while the new item's rows
    // load from storage — annotating with them would stamp wrong `data-seg`
    // indexes on this item's blocks. Wait for this item's own segments.
    if (segs.length === 0 || segs[0].itemId !== it.id) return;
    void (async () => {
      await tick();
      const key = `${it.id}:${segs.length}:${html}`;
      if (!articleEl || lastAnnotatedKey === key) return;
      if (articleEl.dataset.itemId !== it.id) return;
      annotateSentences(articleEl, segs);
      lastAnnotatedKey = key;
      applyHighlight(activeIndex);
    })();
  });

  // Highlight + (optionally) scroll to the active sentence.
  $effect(() => {
    const idx = activeIndex;
    const isPlaying = playing;
    void tick().then(() => {
      applyHighlight(idx);
      if (isPlaying && !autoScrollPaused) scrollToSegment(idx, false);
    });
  });

  function applyHighlight(idx: number): void {
    if (!articleEl) return;
    articleEl.querySelectorAll('[data-seg].active').forEach((el) => {
      el.classList.remove('seg-active-marker');
      el.classList.remove('active');
      el.classList.remove('block-active');
    });
    if (idx < 0) return;
    articleEl.querySelectorAll(`[data-seg="${idx}"]`).forEach((el) => {
      el.classList.add('active');
    });
  }

  function scrollToSegment(idx: number, force: boolean): void {
    if (!scrollEl || !articleEl) return;
    const target = articleEl.querySelector<HTMLElement>(`[data-seg="${idx}"]`);
    if (!target) return;
    if (!force) {
      const cr = scrollEl.getBoundingClientRect();
      const tr = target.getBoundingClientRect();
      // Keep the active sentence visible: scroll only once it leaves the
      // central comfortable band of the viewport.
      if (tr.bottom >= cr.top && tr.top <= cr.bottom - 120) return;
    }
    programmaticScroll = true;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => { programmaticScroll = false; }, 700);
  }

  function onScroll(): void {
    if (programmaticScroll) return;
    if (playing && !autoScrollPaused) autoScrollPaused = true;
  }

  function onArticleClick(e: MouseEvent): void {
    if (window.getSelection()?.toString()) return; // user is selecting text
    const target = (e.target as HTMLElement).closest<HTMLElement>('[data-seg]');
    if (!target || !articleEl?.contains(target)) return;
    if ((e.target as HTMLElement).closest('button, input, textarea, select')) return;
    const idx = Number(target.dataset.seg);
    if (Number.isFinite(idx)) {
      e.preventDefault();
      autoScrollPaused = false;
      onTapSegment(idx);
    }
  }

  function resumeAutoScroll(): void {
    autoScrollPaused = false;
    scrollToSegment(activeIndex, true);
  }

  // When playback stops, allow auto-scroll again on next play.
  $effect(() => {
    if (!playing) autoScrollPaused = false;
  });
</script>

<div class="reader-scroll" bind:this={scrollEl} onscroll={onScroll} id="reader-scroll">
  {#if item}
    <article
      class="reader"
      bind:this={articleEl}
      data-item-id={item.id}
      onclick={onArticleClick}
      aria-label={item.title}
    >
      {@html rendered.html}
    </article>
  {:else}
    <div class="empty">
      <h2>Nothing to listen to yet</h2>
      <p>Add an article by URL, upload a Markdown file or PDF, or paste some text — then press play.</p>
      <button class="primary" onclick={onAdd}>Add your first item</button>
    </div>
  {/if}
</div>

{#if playing && autoScrollPaused}
  <button class="resume-scroll" onclick={resumeAutoScroll}>Resume auto-scroll</button>
{/if}

<style>
  .reader-scroll {
    overflow-y: auto;
    flex: 1;
    min-height: 0;
    scroll-behavior: smooth;
  }
  .resume-scroll {
    position: fixed;
    left: 50%;
    transform: translateX(-50%);
    bottom: calc(var(--player-h) + 18px);
    z-index: 40;
  }
  .empty {
    max-width: 560px;
    margin: 12vh auto;
    padding: 0 24px;
    text-align: center;
  }
</style>
