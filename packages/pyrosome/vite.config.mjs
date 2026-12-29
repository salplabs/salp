import { deviceLiterals } from './deviceLiterals.mjs'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite-plus'

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
export const entries = Object.fromEntries(
  Object.entries(manifest.exports).map(([name, value]) => [name.slice(2), value])
)
export default defineConfig({
  plugins: [deviceLiterals],
  root: fileURLToPath(new URL('.', import.meta.url)),
  build: {
    minify: true,
    // The host chooses which optional backends to preload.
    modulePreload: false,
    rollupOptions: {
      input: { ...entries, scene: '../scene/src/index.ts' },
      preserveEntrySignatures: 'strict'
    }
  }
})
