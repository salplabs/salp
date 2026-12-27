import { defineConfig } from 'vite-plus'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  resolve: { alias: { '~': fileURLToPath(new URL('../app', import.meta.url)) } },
  test: {
    include: ['scripts/headless-sync.bench.test.ts'],
    environment: 'node',
    testTimeout: 300_000,
    maxWorkers: 1
  }
})
