import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { gzipSync } from 'node:zlib'
import { build } from 'vite-plus'
import { expect, it } from 'vite-plus/test'
import { Matcher } from './matching'

/** A feature that does not fit has to become smaller, or load on demand like Markdown does. */
const LARGEST_CLIENT_KB = 21
/** For a key that filters every item of a long list. A whole key may take 1 ms. CI is slower. */
const LONGEST_FILTER_MS = process.env.CI ? 2.1 : 0.7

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
      rolldownOptions: { external: [/^@salplabs\/pegea/, 'marked'] }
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

it('uses one score array besides the supplied order and keeps ties stable when filtering', () => {
  const names = ['ride', 'rider', 'Ride', 'ride', 'block']
  const order = Int32Array.of(3, 2, 1, 0, 4)
  const matcher = new Matcher(names, order, 0)
  const bytes = Object.values(matcher).reduce<number>(
    (n, v) => n + (ArrayBuffer.isView(v) && v !== order ? v.byteLength : 0),
    0
  )
  expect(bytes).toBeLessThanOrEqual(4 * names.length)
  for (const query of ['', 'r', 'ri', 'ride', 'ride', 'ridex', 'b', 'R', '']) {
    matcher.filter(query)
    const fresh = new Matcher(names, order, 0)
    fresh.filter(query)
    const list = (m: Matcher) => Array.from({ length: m.count }, (_, i) => m.at(i))
    expect(list(matcher)).toEqual(list(fresh))
    if (query === 'ride') expect(list(matcher)).toEqual([0, 3, 2, 1])
  }
})

it('preserves preselection when the largest completion key exceeds 32 bits', () => {
  // At this length an ordinary empty-query score would wrap to zero.
  const length = 1 << 19
  const names = new Array<string>(length).fill('item')
  const order = new Int32Array(length)
  for (let i = 0; i < length; i++) order[i] = i
  const matcher = new Matcher(names, order, length - 1)
  matcher.filter('')
  expect(matcher.at(0)).toBe(length - 1)
  expect(matcher.at(1)).toBe(0)
  expect(matcher.at(length - 1)).toBe(length - 2)
})

// Resolve the public package names as a host would, including each package's sideEffects rules.
async function consumer(source: string, format: 'es' | 'iife') {
  const entry = fileURLToPath(new URL('headless.ts', import.meta.url))
  const [{ output }] = (await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'headless-consumer',
        resolveId(id) {
          if (id === entry) return id
        },
        load(id) {
          if (id === entry) return source
        }
      }
    ],
    build: {
      write: false,
      minify: true,
      lib: { entry, formats: [format], name: 'consumer', fileName: 'headless' }
    }
  })) as unknown as [{ output: { code: string; exports: string[] }[] }]
  expect(output).toHaveLength(1)
  return output[0]!
}

it('keeps headless helpers independent of the view and client', async () => {
  const chunk = await consumer(
    `
    export { createSelection, rangeTo, mapPosition } from '@salplabs/pegea'
    export { offsetOf, positionOf } from '@salplabs/pegea-lsp'
  `,
    'es'
  )
  expect(chunk.exports.toSorted()).toEqual([
    'createSelection',
    'mapPosition',
    'offsetOf',
    'positionOf',
    'rangeTo'
  ])
  expect(chunk.code).not.toMatch(/navigator|window|document/)
  expect(gzipSync(chunk.code).length).toBeLessThan(1000)
}, 60_000)

// Bare imports deliberately depend on the registration modules being marked as effectful.
// A fresh realm has no navigator, window or document, even on Node versions with navigator.
it('retains shared colors, mark styles and read-only commands without a browser', async () => {
  const chunk = await consumer(
    `
    import '@salplabs/pegea/extensions/selectionMatches'
    import './diagnostics'
    import './links'
    import './local'
    import './snippet'
    import { defineColor, defineMark, editorCommands, runCommand } from '@salplabs/pegea'

    const next = defineColor('test-color')
    export const missing = ['background', 'bracket-pair', 'error', 'hint', 'link',
      'same-text', 'field', 'field-active'].filter(name => defineColor(name) >= next)
    export const marks = defineMark({ paint: next, place: 'text' })
    export const edited = runCommand({ options: { readOnly: true } }, editorCommands.undo)
  `,
    'iife'
  )
  const result = runInNewContext(chunk.code + '\nconsumer') as {
    missing: string[]
    marks: number
    edited: boolean
  }
  expect(result.missing).toEqual([])
  // Five diagnostic styles, one link, two local features, two snippet fields and one selection match.
  expect(result.marks).toBe(11)
  expect(result.edited).toBe(false)
}, 60_000)
