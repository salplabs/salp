// Bundle the device check into a single page for a phone without a dev server.
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { build } from 'vite-plus'

const root = fileURLToPath(new URL('.', import.meta.url))
const output = { codeSplitting: false }
const result = await build({
  root,
  configFile: false,
  logLevel: 'error',
  base: './',
  resolve: { alias: { '~': resolve(root, '../../app') } },
  plugins: [
    {
      name: 'portable-encoder',
      enforce: 'pre',
      transform(code, id) {
        if (!id.endsWith('/textureEncode.ts')) return
        // Use Vite's inline worker constructor only in the portable build.
        return (
          "import InlineEncoder from './textureEncode.worker.ts?worker&inline'\n" +
          code.replace(/new Worker\(new URL\(.*?import\.meta\.url\),/s, 'new InlineEncoder(')
        )
      }
    }
  ],
  worker: { format: 'iife', rollupOptions: { output } },
  build: {
    write: false,
    assetsInlineLimit: 1000000,
    rollupOptions: { input: resolve(root, 'device.mjs'), output }
  }
})
const [entry, ...extra] = result.output
if (extra.length || entry.type !== 'chunk') throw Error('Expected one self-contained device module')
const html = await readFile(resolve(root, 'index.html'), 'utf8')
await writeFile(
  process.argv[2],
  html.replace(
    /<script type="module">.*?<\/script>/s,
    () => '<script type="module">' + entry.code.replaceAll('</script', '<\\/script') + '</script>'
  )
)
