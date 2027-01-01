import { defineConfig } from 'vite-plus'
import solid from '@solidjs/vite-plugin'

const dedupe = ['solid-js', '@solidjs/web', '@solidjs/signals']
const test = {
  environment: 'jsdom',
  setupFiles: ['./test/setup.ts', './test/solidWarnings.ts'],
  server: { deps: { inline: [/@ui-sdk/, /@solid-primitives/, /solid-js/, /@solidjs/] } }
}
const PRODUCTION = 'src/**/*.production.test.tsx'

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [solid({ performanceTracks: false })],
        resolve: { conditions: ['browser', 'development'], dedupe },
        test: {
          ...test,
          name: 'dom',
          include: ['src/**/*.test.{ts,tsx}', 'gallery/**/*.test.{ts,tsx}'],
          exclude: [PRODUCTION]
        }
      },
      // Solid runs updates in another order in its production build, which is the one that users have.
      {
        plugins: [solid({ performanceTracks: false, dev: false, refresh: false })],
        mode: 'production',
        resolve: { conditions: ['browser'], dedupe },
        test: { ...test, name: 'production', include: [PRODUCTION] }
      }
    ]
  }
})
