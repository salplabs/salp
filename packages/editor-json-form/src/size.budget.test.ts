import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite-plus'
import { expect, it } from 'vite-plus/test'

/**
 * The model and view of a form, and the code that reads and edits JSON. The text editor and the UI
 * components are excluded, because the app loads them anyway. If a change exceeds the limit, make
 * the code smaller. Don't raise the limit.
 */
const LARGEST_FORM_KB = 19.8

it('downloads little', async () => {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(new URL('view/index.ts', import.meta.url)),
        formats: ['es'],
        fileName: 'index'
      },
      rollupOptions: { external: /^@salplabs\/(pegea|ui)/ },
      minify: true
    }
  })
  const [{ output: chunks }] = output as unknown as [{ output: { code?: string }[] }]
  const kilobytes = gzipSync(chunks.map(({ code = '' }) => code).join('')).length / 1024
  console.log(`Form: ${kilobytes.toFixed(1)} KB compressed`)
  expect(kilobytes).toBeGreaterThan(5)
  expect(kilobytes).toBeLessThan(LARGEST_FORM_KB)
}, 60_000)
