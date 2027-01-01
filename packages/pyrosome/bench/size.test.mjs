import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite-plus'
import { expect, it } from 'vite-plus/test'

// The limit covers independently compressed chunks, including the fallback.
// Budget increases are a separate decision from adding a feature.
const MAX_GZIP_BYTES = 37_800
const MAX_GROUPED_GZIP_BYTES = 40_400
const CURRENT_TARGET = 25 * 1024

it('keeps every Pyrosome entry and both backends inside the distribution budget', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const entry = Object.fromEntries(
    Object.entries(manifest.exports).map(([name, value]) => [name.slice(2), value])
  )
  const output = await build({
    root,
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      minify: true,
      rollupOptions: { input: entry, preserveEntrySignatures: 'strict' }
    }
  })
  const entries = new Set()
  let raw = 0,
    gzip = 0
  for (const result of Array.isArray(output) ? output : [output]) {
    for (const file of result.output) {
      if (file.type === 'chunk' && file.isEntry) entries.add(file.name)
      const bytes = Buffer.from(file.type === 'chunk' ? file.code : file.source)
      raw += bytes.length
      gzip += gzipSync(bytes).length
    }
  }
  console.info(`Pyrosome distribution ${raw} bytes, ${gzip} bytes gzip`)
  if (gzip > CURRENT_TARGET || raw > 56 * 1024)
    console.warn(`Pyrosome grew beyond its initial target (${raw} bytes, ${gzip} bytes gzip)`)
  expect(entries).toEqual(new Set(Object.keys(entry)))
  expect(raw).toBeGreaterThan(0)
  expect(gzip).toBeLessThan(MAX_GZIP_BYTES)
}, 60_000)

// The actual distribution has no grouping rules and must pass its own limit. The old
// grouping stays as an additional regression test.
const legacyOutput = {
  codeSplitting: {
    groups: [
      {
        name: 'surface',
        test: /\/pyrosome\/src\/(device|program|ground|primitive|entityUniforms|fallback|spriteTextures|target)\.ts$/,
        priority: 10
      },
      {
        name: 'core',
        test: /\/pyrosome\/src\/(orbit|image|pose|spatial|entity|world|blockUv|billboards)\.ts$/,
        priority: 5
      },
      { name: 'previews', test: /\/pyrosome\/src\/(material|materialShader|tiles)\.ts$/ },
      { name: 'webgpu', test: /\/pyrosome\/src\/(gpu|entityGpu|worldGpu)\.ts$/ },
      { name: 'webgl', test: /\/pyrosome\/src\/(gl|entityGl|worldGl)\.ts$/ }
    ]
  }
}
for (const grouped of [false, true])
  it(
    grouped
      ? 'keeps the original grouping small'
      : 'counts every independently compressed renderer and scene chunk',
    async () => {
      const { default: config, entries } = await import('../vite.config.mjs')
      const result = await build({
        ...config,
        configFile: false,
        logLevel: 'error',
        build: {
          ...config.build,
          write: false,
          rollupOptions: {
            ...config.build.rollupOptions,
            output: grouped ? legacyOutput : undefined
          }
        }
      })
      const names = new Set()
      let raw = 0,
        gzip = 0
      const chunks = new Map()
      for (const output of Array.isArray(result) ? result : [result]) {
        for (const file of output.output) {
          if (file.type === 'chunk') {
            if (file.isEntry) names.add(file.name)
            chunks.set(file.name, file)
          }
          const bytes = Buffer.from(file.type === 'chunk' ? file.code : file.source)
          raw += bytes.length
          const compressed = gzipSync(bytes).length
          if (!grouped) console.info(file.name ?? file.fileName, compressed)
          gzip += compressed
        }
      }
      expect(names).toEqual(new Set([...Object.keys(entries), 'scene']))
      for (const name of grouped
        ? ['webgl', 'webgpu']
        : ['gl', 'gpu', 'worldGl', 'worldGpu', 'entityGl', 'entityGpu'])
        expect(chunks.get(name)?.code.length).toBeGreaterThan(0)
      console.info(
        `Pyrosome + scene ${grouped ? 'legacy' : 'ungrouped'} distribution ${raw} bytes, ${gzip} bytes gzip`
      )
      expect(gzip).toBeLessThan(grouped ? MAX_GROUPED_GZIP_BYTES : 44050)
    },
    60000
  )
