import { deviceLiterals } from '../../pyrosome/deviceLiterals.mjs'
import { appendFileSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { comparisonIcons } from './icons'
import solid from '@solidjs/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, defaultClientConditions, type Plugin } from 'vite-plus'

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url))

/** The icons are data, which `license` below doesn't see. */
const iconLicenses = () => ({
  name: 'icon-licenses',
  closeBundle() {
    for (const name of ['LICENSE-icons.txt', 'LICENSE-mdi.txt'])
      appendFileSync(
        path('../dist/licenses.md'),
        `\n${readFileSync(path(`../../ui/${name}`), 'utf8')}`
      )
  }
})

/** Count the complete script, including embedded assets. A worker or other
 * separate chunk would be missing from the standalone report. */
const previewBudget: Plugin = {
  name: 'preview-budget',
  generateBundle(_, bundle) {
    const script = bundle['visuals.js']
    if (!script || script.type !== 'chunk') this.error('Missing visuals.js')
    for (const entry of Object.values(bundle))
      if (entry !== script && /\.(?:m?js|wasm)$/.test(entry.fileName))
        this.error(`Unexpected preview payload ${entry.fileName}`)
    const bytes = Buffer.byteLength(script.code)
    const gzip = gzipSync(script.code).length
    if (bytes > 1536 * 1024 || gzip > 460 * 1024)
      this.error(
        `Actions preview exceeded 1536 KiB raw or 460 KiB gzip (${bytes} bytes, ${gzip} bytes gzip)`
      )
  }
}

/** One script without imports: the page loads nothing. */
export default defineConfig({
  root: path('.'),
  plugins: [
    deviceLiterals,
    solid({ performanceTracks: false }),
    tailwindcss(),
    iconLicenses(),
    previewBudget
  ],
  resolve: {
    conditions: ['salp-standalone', ...defaultClientConditions],
    dedupe: ['solid-js', '@solidjs/web', '@solidjs/signals']
  },
  define: {
    'process.env.NODE_ENV': '"production"',
    __ICONS__: JSON.stringify(comparisonIcons)
  },
  build: {
    outDir: path('../dist'),
    emptyOutDir: true,
    // Of the packages in the script; published beside it.
    license: { fileName: 'licenses.md' },
    lib: { entry: path('main.tsx'), formats: ['iife'], name: 'salpVisuals' },
    rollupOptions: { output: { entryFileNames: 'visuals.js' } }
  }
})
