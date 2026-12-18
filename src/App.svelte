<script lang="ts">
  import { onMount } from 'svelte';
  onMount(() => {
    void import('./lib/phonon');
    void import('./lib/liteparse');
  });
</script>

<h1>Playlist TTS</h1>
