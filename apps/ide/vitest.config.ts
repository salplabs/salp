import { defineConfig } from 'vite-plus'
import solid from '@solidjs/vite-plugin'
import { fileURLToPath } from 'node:url'
import { sharedModulesPlugin } from './build/sharedModules.mjs'

export const setupFiles = [
  'test/browserStorage.ts',
  'test/installEditors.ts',
  'test/setupUi.ts',
  '../../packages/ui/test/solidWarnings.ts'
]

export default defineConfig({
  plugins: [sharedModulesPlugin(), solid({ performanceTracks: false })],
  resolve: {
    conditions: ['browser', 'development'],
    alias: {
      '~': fileURLToPath(new URL('./app', import.meta.url)),
      '@': fileURLToPath(new URL('./app', import.meta.url))
    },
    dedupe: ['solid-js', '@solidjs/web', '@solidjs/signals']
  },
  test: {
    projects: [
      {
        test: {
          name: 'node',
          environment: 'node',
          include: ['app/**/*.test.ts'],
          exclude: ['app/**/ui/**'],
          setupFiles
        }
      },
      // Build plugins and lint configuration run in Node without the IDE setup.
      {
        test: {
          name: 'tooling',
          environment: 'node',
          include: ['build/**/*.test.mjs'],
          exclude: ['build/**/*.integration.test.mjs']
        }
      },
      // Production graph builds consume the generated WASM artifacts.
      {
        test: {
          name: 'build-integration',
          environment: 'node',
          include: ['build/**/*.integration.test.mjs']
        }
      },
      {
        test: {
          name: 'dom',
          environment: 'jsdom',
          include: [
            'app/**/ui/**/*.test.ts',
            'app/**/*.test.tsx',
            'sidecar/**/*.test.ts',
            'sidecar/**/*.test.tsx'
          ],
          setupFiles
        }
      }
    ],
    server: { deps: { inline: [/@ui-sdk/, /@solid-primitives/, /solid-js/, /@solidjs/] } }
  }
})
