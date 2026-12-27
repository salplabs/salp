import { defineConfig } from 'vite-plus'
import base, { setupFiles } from './vitest.config'

/** Explicit opt-in: attribution has no cost in normal tests or application builds. */
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    projects: undefined,
    setupFiles,
    environment: 'jsdom',
    include: ['solid/verification/*.attribution.tsx']
  }
})
