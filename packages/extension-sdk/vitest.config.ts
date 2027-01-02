import { defineConfig } from 'vite-plus'
import solid from '@solidjs/vite-plugin'

const dedupe = ['solid-js', '@solidjs/web', '@solidjs/signals']

export default defineConfig({
  plugins: [solid({ performanceTracks: false, dev: false, refresh: false })],
  resolve: { conditions: ['browser'], dedupe },
  test: {
    environment: 'jsdom',
    testTimeout: process.env.CI ? 60_000 : 30_000,
    server: {
      deps: {
        inline: [/@ui-sdk/, /@solid-primitives/, /solid-js/, /@solidjs/]
      }
    }
  }
})
