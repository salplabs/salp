import { defineConfig } from 'vite-plus'

export default defineConfig({
  // Desktop build hooks, notices and resource staging; the shell is tested by Cargo.
  test: { include: ['scripts/**/*.test.mjs'] }
})
