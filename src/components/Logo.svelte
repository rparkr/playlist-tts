<script lang="ts">
  let { size = 34 }: { size?: number } = $props();
</script>

<img src="{import.meta.env.BASE_URL}logo.svg" alt="Playlist TTS logo" width={size} height={size} class="logo" />

<style>
  .logo { border-radius: 22%; flex: none; display: block; }
</style>
