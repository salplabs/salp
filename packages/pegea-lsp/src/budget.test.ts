import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite-plus'
import { expect, it } from 'vite-plus/test'
import { Matcher } from './matching'

/** A feature that does not fit has to become smaller, or load on demand like Markdown does. */
const LARGEST_CLIENT_KB = 21.5
/** For a key that filters every item of a long list. A whole key may take 1 ms. */
const LONGEST_FILTER_MS = 0.7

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
      minify: true,
      rolldownOptions: { external: [/^@salpland\/pegea/, 'marked'] }
    }
  })
  const [{ output: chunks }] = output as unknown as [
    { output: { code?: string; isDynamicEntry?: boolean }[] }
  ]
  const kilobytes =
    gzipSync(chunks.map(({ code = '', isDynamicEntry }) => (isDynamicEntry ? '' : code)).join(''))
      .length / 1024
  console.log(`Language client: ${kilobytes.toFixed(1)} KB compressed`)
  expect(kilobytes).toBeGreaterThan(5)
  expect(kilobytes).toBeLessThan(LARGEST_CLIENT_KB)
}, 60_000)

it('filters 5,000 items within a frame that has other work to do', () => {
  const words = ['block', 'item', 'entity', 'spawn', 'rider', 'health', 'color', 'texture']
  const names = Array.from(
    { length: 5000 },
    (_, index) => `minecraft:${words[index % 8]!}_${words[(index >> 3) % 8]!}_${index}`
  )
  const matcher = new Matcher(
    names,
    Int32Array.from(names, (_, index) => index)
  )
  const times: number[] = []
  for (let run = 0; run < 60; run++)
    for (const typed of ['r', 'ri', 'rid', 'ride']) {
      const start = performance.now()
      matcher.filter(typed)
      times.push(performance.now() - start)
    }
  const typical = times.sort((a, b) => a - b)[times.length >> 1]!
  console.log(`Filtering: ${typical.toFixed(3)} ms`)
  expect(matcher.count).toBeGreaterThan(500)
  expect(typical).toBeLessThan(LONGEST_FILTER_MS)
})
