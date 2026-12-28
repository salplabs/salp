import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite-plus'
import { expect, it } from 'vite-plus/test'

/**
 * A feature that does not fit has to become smaller, or load on demand from outside the core.
 * Raising the limit is a decision of its own, never part of a feature.
 */
const LARGEST_CORE_KB = 42

it('downloads little', async () => {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(new URL('index.ts', import.meta.url)),
        formats: ['es'],
        fileName: 'index'
      },
      minify: true
    }
  })
  const [{ output: chunks }] = output as unknown as [{ output: { code?: string }[] }]
  const kilobytes = gzipSync(chunks.map(({ code = '' }) => code).join('')).length / 1024
  console.log(`Core: ${kilobytes.toFixed(1)} KB compressed`)
  expect(kilobytes).toBeGreaterThan(10)
  expect(kilobytes).toBeLessThan(LARGEST_CORE_KB)
}, 60_000)
