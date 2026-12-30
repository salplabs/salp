import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite-plus'
import { expect, it } from 'vite-plus/test'

/**
 * A feature that does not fit has to become smaller, or load on demand from outside the core.
 * Raising the limit is a decision of its own, never part of a feature.
 */
const LARGEST_CORE_KB = 39.7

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
  const [{ output: chunks }] = output as unknown as [
    { output: { code?: string; moduleIds?: string[] }[] }
  ]
  expect(chunks.flatMap(c => c.moduleIds).join()).not.toContain('/extensions/')
  const kilobytes = gzipSync(chunks.map(({ code = '' }) => code).join('')).length / 1024
  console.log(`Core: ${kilobytes.toFixed(1)} KB compressed`)
  expect(kilobytes).toBeGreaterThan(10)
  expect(kilobytes).toBeLessThan(LARGEST_CORE_KB)
}, 60_000)

/** Marginal cost. The host already imports the model, view and shared feature helpers. */
const limits = {
  split: 1400,
  suggestions: 1250,
  peek: 1600,
  codeLens: 2350,
  linkedEditing: 1200,
  minimap: 1300,
  overview: 2700,
  drag: 1900,
  guides: 1900,
  search: 4500,
  stickyLines: 3000,
  selectionMatches: 850,
  directives: 1300,
  git: 8000,
  'diff/index': 8500
}
it('keeps extensions separate and small', async () => {
  for (const [name, limit] of Object.entries(limits)) {
    const [{ output }] = (await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        write: false,
        minify: true,
        lib: {
          entry: fileURLToPath(new URL(`extensions/${name}.ts`, import.meta.url)),
          formats: ['es'],
          fileName: 'index'
        },
        rolldownOptions: { external: id => id.startsWith('../') }
      }
    })) as unknown as [{ output: { code?: string; moduleIds?: string[] }[] }]
    const n = gzipSync(output.map(c => c.code ?? '').join('')).length
    console.log(name, n)
    if (name === 'git') expect(output.flatMap(c => c.moduleIds).join()).not.toContain('diffView.ts')
    expect.soft(n, name).toBeLessThan(limit)
  }
}, 60000)

/** One graph for each scenario. The marginal cost includes private helpers and
 * the commands that weren't already reached by the editor's basic keymap. */
async function bundle(entries: string[]) {
  const id = fileURLToPath(new URL('virtual-budget.ts', import.meta.url))
  const source = entries
    .map(
      (name, i) =>
        'export * as e' +
        i +
        ' from ' +
        JSON.stringify(fileURLToPath(new URL(name + '.ts', import.meta.url)))
    )
    .join('\n')
  const [{ output }] = (await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'budget',
        resolveId(key) {
          if (key === id) return id
        },
        load(key) {
          if (key === id) return source
        }
      }
    ],
    build: { write: false, minify: true, lib: { entry: id, formats: ['es'], fileName: 'budget' } }
  })) as unknown as [{ output: { code?: string; moduleIds?: string[] }[] }]
  return {
    bytes: gzipSync(output.map(c => c.code ?? '').join('')).length,
    ids: output.flatMap(c => c.moduleIds ?? [])
  }
}
it('fits the desktop editor and all extension entry points into their combined budgets', async () => {
  const editor = ['index', 'gpu/index']
  const common = [
    ...editor,
    'commands',
    ...[
      'drag',
      'linkedEditing',
      'codeLens',
      'guides',
      'stickyLines',
      'selectionMatches',
      'directives',
      'search',
      'git',
      'minimap',
      'overview'
    ].map(name => 'extensions/' + name)
  ]
  const base = await bundle(editor)
  const normal = await bundle(common)
  const all = await bundle([
    ...editor,
    'commands',
    ...Object.keys(limits).map(name => 'extensions/' + name)
  ])
  console.log(
    'Editor',
    base.bytes,
    'normal',
    normal.bytes,
    'all',
    all.bytes,
    'extensions',
    all.bytes - base.bytes
  )
  expect(normal.ids.join()).not.toMatch(/extensions\/(peek|suggestions)\.ts/)
  expect.soft(base.bytes).toBeLessThanOrEqual(50210)
  expect.soft(all.bytes - base.bytes).toBeLessThanOrEqual(29660)
  expect.soft(normal.bytes).toBeLessThanOrEqual(76000)
  expect.soft(all.bytes).toBeLessThan(79760)
}, 60000)
