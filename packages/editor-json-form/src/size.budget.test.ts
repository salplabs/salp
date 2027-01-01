import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite-plus'
import { expect, it } from 'vite-plus/test'

/**
 * The model of a form, its view, and what both need to read and edit JSON. Documents belong to the
 * text editor and the reader of typed numbers to the number fields, which are there already. A feature that does not fit has to become smaller. Raising
 * the limit is a decision of its own, never part of a feature.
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
