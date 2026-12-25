<script lang="ts">
  import { X } from 'lucide-svelte';
  import { getItem } from '../lib/db';
  import { makeSnippet, searchItems, type SearchIndex } from '../lib/search';

  interface Props {
    open: boolean;
    index: SearchIndex | null;
    onClose: () => void;
    onJump: (playlistId: string, itemId: string) => void;
  }

  let { open, index, onClose, onJump }: Props = $props();

  let query = $state('');
  let snippets = $state<Record<string, string>>({});

  const hits = $derived(open && index ? searchItems(index, query) : []);

  $effect(() => {
    if (!open) return;
    void (async () => {
      const out: Record<string, string> = {};
      for (const hit of hits.slice(0, 25)) {
        const item = await getItem(hit.itemId);
        if (item) out[hit.itemId] = makeSnippet(item.markdown, query);
      }
      snippets = out;
    })();
  });
</script>

{#if open}
  <div class="backdrop" onclick={onClose} role="presentation"></div>
  <section class="sheet sheet-sm" aria-label="Search">
    <header class="sheet-head">
      <h2>Search all playlists</h2>
      <button class="icon-btn" onclick={onClose} aria-label="Close search"><X size={20} aria-hidden="true" /></button>
    </header>
    <input
      class="search-input"
      type="search"
      bind:value={query}
      placeholder="Search titles and article text…"
    />
    {#if query.trim()}
      <div class="results">
        {#each hits as hit (hit.itemId)}
          <button class="result" onclick={() => onJump(hit.playlistId, hit.itemId)}>
            <span class="result-title">{hit.title}</span>
            <span class="result-meta">{hit.playlistTitle}</span>
            {#if snippets[hit.itemId]}<span class="result-snippet">{snippets[hit.itemId]}</span>{/if}
          </button>
        {:else}
          <p class="hint">No matches for “{query}”.</p>
        {/each}
      </div>
    {:else}
      <p class="hint">Search covers item titles, article text, and playlist names across every playlist.</p>
    {/if}
  </section>
{/if}
