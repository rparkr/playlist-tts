<script lang="ts">
  import { X } from 'lucide-svelte';
  import { addFromUrl, addPaste, addUploadFile } from '../lib/ingest';
  import type { Item } from '../lib/types';

  interface Props {
    open: boolean;
    playlistId: string;
    onClose: () => void;
    onAdded: (item: Item) => void;
    onToast: (msg: string, isError?: boolean) => void;
  }

  let { open, playlistId, onClose, onAdded, onToast }: Props = $props();

  let tab = $state<'url' | 'file' | 'paste'>('url');
  let url = $state('');
  let pasteText = $state('');
  let pasteTitle = $state('');
  let busyMsg = $state('');

  async function run(task: () => Promise<Item>): Promise<void> {
    busyMsg = busyMsg || 'Working…';
    try {
      const item = await task();
      onToast(`Added “${item.title}”`);
      onAdded(item);
      url = '';
      pasteText = '';
      pasteTitle = '';
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e), true);
    } finally {
      busyMsg = '';
    }
  }

  function submitUrl(): void {
    void run(() => addFromUrl(url, playlistId, (m) => { busyMsg = m; }));
  }

  function submitPaste(): void {
    if (!pasteText.trim()) { onToast('Paste some text first.', true); return; }
    void run(() => addPaste(pasteText, playlistId, pasteTitle || undefined));
  }

  async function onFiles(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const files = [...(input.files ?? [])];
    input.value = '';
    if (!files.length) return;
    for (const file of files) {
      await run(() => addUploadFile(file, playlistId, (m) => { busyMsg = `${file.name}: ${m}`; }));
    }
  }
</script>

{#if open}
  <div class="backdrop" onclick={onClose} role="presentation"></div>
  <section class="sheet sheet-sm" aria-label="Add item">
    <header class="sheet-head">
      <h2>Add item</h2>
      <button class="icon-btn" onclick={onClose} aria-label="Close add dialog"><X size={20} aria-hidden="true" /></button>
    </header>

    <div class="tabs" role="tablist">
      <button role="tab" class:selected={tab === 'url'} aria-selected={tab === 'url'} onclick={() => { tab = 'url'; }}>Web article / PDF / YouTube</button>
      <button role="tab" class:selected={tab === 'file'} aria-selected={tab === 'file'} onclick={() => { tab = 'file'; }}>Upload file</button>
      <button role="tab" class:selected={tab === 'paste'} aria-selected={tab === 'paste'} onclick={() => { tab = 'paste'; }}>Paste text</button>
    </div>

    {#if busyMsg}
      <p class="busy" aria-live="polite">{busyMsg}</p>
      <div class="busy-bar" aria-hidden="true"></div>
    {/if}

    {#if tab === 'url'}
      <form onsubmit={(e) => { e.preventDefault(); submitUrl(); }}>
        <label>
          Page, PDF, or video URL
          <input type="url" bind:value={url} placeholder="https://example.com/article" required />
        </label>
        <p class="hint">Remote PDFs and YouTube need the companion server (Settings). Articles use it too, with a direct-fetch fallback.</p>
        <button class="primary" type="submit" disabled={!url.trim() || !!busyMsg}>Fetch &amp; add</button>
      </form>
    {:else if tab === 'file'}
      <label class="drop">
        <input
          type="file"
          accept=".md,.markdown,.txt,.pdf,image/*"
          multiple
          onchange={(e) => void onFiles(e)}
        />
        <span>Choose Markdown, text, PDF, or image files</span>
        <span class="hint">PDFs and images are parsed on-device (LiteParse OCR) by default: scanned pages need a one-time ~34 MB OCR download (progress shown), then everything works offline. Digital PDFs with a text layer skip the download. Enable “Parse PDFs/images on the server” in Settings to parse on your companion server instead.</span>
      </label>
    {:else}
      <form onsubmit={(e) => { e.preventDefault(); submitPaste(); }}>
        <label>
          Title (optional — defaults to the first heading)
          <input bind:value={pasteTitle} placeholder="My article" />
        </label>
        <label>
          Markdown or plain text
          <textarea bind:value={pasteText} rows="10" placeholder="# Heading&#10;&#10;Paste text here…" required></textarea>
        </label>
        <button class="primary" type="submit" disabled={!pasteText.trim() || !!busyMsg}>Add to playlist</button>
      </form>
    {/if}
  </section>
{/if}
