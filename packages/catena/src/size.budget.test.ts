import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite-plus'
import { expect, it } from 'vite-plus/test'

/**
 * With both renderers and the shared GPU connection. A feature that does not fit has to become
 * smaller. Raising the limit is a decision of its own, never part of a feature.
 */
const LARGEST_ENGINE_KB = 24.9

async function bundle(entry: string) {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(new URL(entry, import.meta.url)),
        formats: ['es'],
        fileName: 'index'
      },
      minify: true
    }
  })
  const [{ output: chunks }] = output as unknown as [{ output: { code?: string }[] }]
  return chunks.map(({ code = '' }) => code).join('')
}

it('keeps renderers out of public graph helpers', async () => {
  const code = await bundle('../bench/headless.ts')
  expect(code).toContain('leftPin')
  expect(code).toContain('rowBits')
  expect(code).not.toContain('navigator')
  expect(gzipSync(code).length).toBeLessThan(512)
}, 60_000)

it('downloads little', async () => {
  const kilobytes = gzipSync(await bundle('index.ts')).length / 1024
  console.log(`Engine: ${kilobytes.toFixed(1)} KB compressed`)
  expect(kilobytes).toBeGreaterThan(5)
  expect(kilobytes).toBeLessThan(LARGEST_ENGINE_KB)
}, 60_000)
