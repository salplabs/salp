import { defineConfig } from 'vite-plus'

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/**/*.test.mjs'] } },
      // Compiled-artifact checks; `pnpm verify` builds the bindings first.
      { test: { name: 'smoke', include: ['smoke/**/*.test.mjs'], testTimeout: 600_000 } }
    ]
  }
})
