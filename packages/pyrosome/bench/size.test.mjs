import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite-plus'
import { expect, it } from 'vite-plus/test'

// The limit covers independently compressed chunks, including the fallback.
// Budget increases are a separate decision from adding a feature.
const MAX_GZIP_BYTES = 42_000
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

it('ships the complete renderer and scene distribution under 42 kB gzip', async () => {
  const { default: config, entries } = await import('../vite.config.mjs')
  const result = await build({
    ...config,
    configFile: false,
    logLevel: 'error',
    build: { ...config.build, write: false }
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
      gzip += gzipSync(bytes).length
    }
  }
  expect(names).toEqual(new Set([...Object.keys(entries), 'scene']))
  for (const name of ['webgl', 'webgpu']) expect(chunks.get(name)?.code.length).toBeGreaterThan(0)
  console.info(`Pyrosome + scene distribution ${raw} bytes, ${gzip} bytes gzip`)
  expect(gzip).toBeLessThan(MAX_GZIP_BYTES)
}, 60000)
