import { defineConfig } from 'vite-plus'

export default defineConfig({
  test: { include: ['scripts/*.bench.test.ts'], environment: 'node', testTimeout: 600_000 }
})
