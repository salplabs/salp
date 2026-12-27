import { defineConfig } from 'vite-plus'
import solid from '@solidjs/vite-plugin'
export default defineConfig({
  plugins: [solid({ performanceTracks: false })],
  resolve: {
    conditions: ['browser', 'development'],
    dedupe: ['solid-js', '@solidjs/web', '@solidjs/signals']
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}', 'gallery/**/*.test.{ts,tsx}'],
    setupFiles: ['./test/setup.ts'],
    server: { deps: { inline: [/@ui-sdk/, /@solid-primitives/, /solid-js/, /@solidjs/] } }
  }
})
