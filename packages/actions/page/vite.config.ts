import { appendFileSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { comparisonIcons } from './icons'
import solid from '@solidjs/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite-plus'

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

/** One script without imports: the page loads nothing. */
export default defineConfig({
  root: path('.'),
  plugins: [solid({ performanceTracks: false }), tailwindcss(), iconLicenses()],
  resolve: { dedupe: ['solid-js', '@solidjs/web', '@solidjs/signals', 'three'] },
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
    rollupOptions: { output: { entryFileNames: 'visuals.js', inlineDynamicImports: true } }
  }
})
