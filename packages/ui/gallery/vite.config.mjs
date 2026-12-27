import { defineConfig } from 'vite-plus'
import solid from '@solidjs/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [solid({ performanceTracks: false }), tailwindcss()],
  resolve: { dedupe: ['solid-js', '@solidjs/web', '@solidjs/signals'] },
  optimizeDeps: { exclude: ['@ui-sdk/core'] },
  server: { host: '127.0.0.1', port: 3002, strictPort: true },
  preview: { host: '127.0.0.1', port: 3002, strictPort: true },
  build: { outDir: '../dist/gallery', emptyOutDir: true }
})
