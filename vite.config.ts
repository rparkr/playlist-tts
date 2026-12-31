import { svelte } from '@sveltejs/vite-plugin-svelte';
import { VitePWA } from 'vite-plugin-pwa';
import { defineConfig } from 'vite';

export default defineConfig({
  base: process.env.VITE_BASE ?? '/',
  plugins: [
    svelte(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['logo.svg', 'icons/*.png'],
      manifest: {
        name: 'Playlist TTS',
        short_name: 'Playlist TTS',
        description: 'Organize web pages and PDFs into playlists and listen with text-to-speech.',
        theme_color: '#0f172a',
        background_color: '#0f172a',
        display: 'standalone',
        start_url: '.',
        scope: '.',
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // App shell only. TTS/OCR model files use the Cache API via their own
        // loaders (phonon-tts) / browser HTTP cache, never the SW precache.
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        navigateFallback: 'index.html',
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.pathname.endsWith('.wasm'),
            handler: 'CacheFirst',
            options: { cacheName: 'wasm-assets', expiration: { maxEntries: 20 } },
          },
          {
            // Article images stay viewable offline once seen.
            urlPattern: ({ request }) => request.destination === 'image',
            handler: 'CacheFirst',
            options: {
              cacheName: 'remote-images',
              expiration: { maxEntries: 120, maxAgeSeconds: 60 * 60 * 24 * 30 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
  // phonon-tts loads its inference worker as a module worker.
  worker: { format: 'es' },
  optimizeDeps: {
    // The dev dependency optimizer cannot emit phonon-tts's
    // `new Worker(new URL('./worker.js', import.meta.url))` worker file
    // (it rewrites it to a nonexistent .vite/deps/worker.js?worker_file URL,
    // so the worker 404s and Phonon fails with "could not start").
    // Excluding the WASM packages makes dev serve their real ESM + worker
    // files; production builds are unaffected (Rollup bundles them).
    exclude: ['phonon-tts', '@llamaindex/liteparse-wasm'],
  },
  build: { target: 'es2022' },
});
