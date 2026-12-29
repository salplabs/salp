#!/usr/bin/env node
/** Check independent site/IDE outputs and demand-loaded studio boundaries. */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkNoVanillaAssets } from './vanillaAssets.mjs'

export const STUDIO_CONTRIBUTIONS = {
  'json-form': {
    source: 'app/features/json-form/jsonFormFeatureContribution.ts'
  },
  flow: {
    source: 'app/features/flow/flowFeatureContribution.ts'
  },
  spatial: {
    source: 'app/features/spatial/spatialFeatureContribution.ts'
  },
  texture: {
    source: 'app/features/texture/textureFeatureContribution.ts'
  },
  model: {
    source: 'app/features/model/modelFeatureContribution.ts'
  },
  particle: {
    source: 'app/features/particle/particleFeatureContribution.ts'
  },
  dialogue: {
    source: 'app/features/dialogue/dialogueFeatureContribution.ts'
  },
  'server-preview': {
    source: 'app/features/serverPreview/serverPreviewFeatureContribution.ts'
  }
}

/** Vite can merge HTML entries and emit shared chunks under hashed manifest keys. */
export function studioManifestEntries(manifest, { allowMissingServerPreview = false } = {}) {
  return Object.entries(STUDIO_CONTRIBUTIONS).flatMap(([name, { source }]) => {
    const matches = Object.entries(manifest).filter(([key, entry]) => (entry.src ?? key) === source)
    if (allowMissingServerPreview && name === 'server-preview' && matches.length === 0) return []
    assert.equal(
      matches.length,
      1,
      `expected exactly one ${name} studio contribution in the manifest`
    )
    const [key, entry] = matches[0]
    assert.equal(entry.isDynamicEntry, true, `${source} must remain dynamic`)
    return [{ name, source, key, entry }]
  })
}

function htmlModuleFiles(html) {
  const files = new Set()
  for (const tag of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    const attributes = Object.fromEntries(
      [...tag[0].matchAll(/([\w-]+)\s*=\s*["']([^"']*)["']/g)].map(([, name, value]) => [
        name.toLowerCase(),
        value
      ])
    )
    const value =
      attributes.type === 'module'
        ? attributes.src
        : attributes.rel === 'modulepreload'
          ? attributes.href
          : undefined
    if (!value) continue
    const url = new URL(value, 'https://salp.invalid/')
    assert.equal(url.origin, 'https://salp.invalid', 'the IDE entry must load local modules')
    files.add(decodeURIComponent(url.pathname).replace(/^\//, ''))
  }
  assert.notEqual(files.size, 0, 'the IDE HTML must contain an emitted module entry')
  return files
}

/** Follow the script and modulepreload roots through static imports. */
export function staticManifestGraph(manifest, html) {
  const htmlFiles = htmlModuleFiles(html)
  const roots = []
  for (const file of htmlFiles) {
    const matches = Object.entries(manifest).filter(([, entry]) => entry.file === file)
    assert.notEqual(matches.length, 0, `HTML module ${file} is missing from the manifest`)
    roots.push(...matches.map(([key]) => key))
  }
  const reachable = new Set()
  const visit = key => {
    assert.ok(manifest[key], `manifest import ${key} is missing`)
    if (reachable.has(key)) return
    reachable.add(key)
    for (const dependency of manifest[key].imports ?? []) visit(dependency)
  }
  roots.forEach(visit)
  return { reachable, htmlFiles, visit }
}

/** Include asynchronous bootstrap imports while preserving studio split points. */
function startupManifestGraph(manifest, html) {
  const { reachable, htmlFiles, visit } = staticManifestGraph(manifest, html)
  // Rolldown can inline main into each HTML entry. Identify the loader by
  // its shell import, since unrelated modules can also be named "main".
  const mains = [...reachable].filter(key =>
    manifest[key].dynamicImports?.some(dependency => {
      const entry = manifest[dependency]
      return entry?.src === 'solid/shell/mountShell.tsx' || entry?.name === 'mountShell'
    })
  )
  assert.equal(mains.length, 1, 'the HTML must reach exactly one Solid main entry')
  const main = manifest[mains[0]]
  // Every async edge in main belongs to application startup. Development
  // galleries and examples have their own entry and cannot hide behind this graph.
  for (const key of main.dynamicImports ?? []) visit(key)
  for (const [source, name] of [
    ['app/features/composeIdeContributions.ts', 'composeIdeContributions'],
    ['app/workbench/editor/ideComposition.ts', 'ideComposition'],
    ['solid/runtime/host.ts', 'host'],
    ['solid/runtime/mount.ts', 'mount'],
    ['solid/shell/mountShell.tsx', 'mountShell'],
    ['solid/extensions/createUiExtensions.ts', 'createUiExtensions']
  ]) {
    assert.ok(
      [...reachable].some(
        key => (manifest[key].src ?? key) === source || manifest[key].name === name
      ),
      `startup bootstrap ${source} is missing from the manifest graph`
    )
  }
  return { reachable, htmlFiles }
}

// Extension registrations are eager. Their implementations load on first use.
export const EXTENSION_IMPLEMENTATIONS = [
  '../../extensions/blockbench/unwrap.ts',
  '../../extensions/feature-dependencies/keep-list.ts',
  '../../extensions/feature-dependencies/dependency-view.tsx',
  '../../extensions/salp-vanilla-packs/VanillaExplorer.tsx'
]

export function checkIdeStartup({ manifest, html, readChunk }) {
  const studios = studioManifestEntries(manifest)
  const { reachable, htmlFiles } = startupManifestGraph(manifest, html)
  const startupCode = [...reachable]
    .map(key => manifest[key].file)
    .filter(file => file.endsWith('.js'))
    .map(readChunk)
    .join('\n')
  for (const icon of ['folder-tree', 'hard-drive', 'file-code']) {
    // Either a selected record or a tree-shaken glyph registration must carry
    // actual geometry in this graph. A name in a lazy metadata asset is insufficient.
    const name = `["'\x60](?:i-lucide-|lucide:)?${icon}["'\x60]`
    const record = `${name}\\s*:\\s*(?:\\{\\s*["']?body["']?\\s*:|["'\x60])`
    const registration = `${name}\\s*,\\s*\\{\\s*["']?body["']?\\s*:`
    // The icon compiler also registers a name and a literal SVG body directly.
    const glyph = `\\(\\s*${name}\\s*,\\s*["'\x60]<path\\b`
    assert.match(
      startupCode,
      new RegExp(`(?:${record}|${registration}|${glyph})`),
      `${icon} must be bundled before the offline hub renders`
    )
  }
  for (const source of EXTENSION_IMPLEMENTATIONS) {
    assert.equal(manifest[source]?.isDynamicEntry, true, `${source} must remain dynamic`)
    assert.equal(reachable.has(source), false, `${source} leaked onto the startup import graph`)
  }
  for (const { source, key, entry } of studios) {
    assert.equal(reachable.has(key), false, `${source} leaked onto the startup import graph`)
    assert.equal(htmlFiles.has(entry.file), false, `${source} must not be preloaded by HTML`)
  }
  return { studios, reachable }
}

function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)]
  )
}

function checkWebBuild(ide, site) {
  checkNoVanillaAssets({ outputs: [ide, site] })
  const manifest = JSON.parse(readFileSync(join(ide, '.vite/manifest.json'), 'utf8'))
  const { studios } = checkIdeStartup({
    manifest,
    html: readFileSync(join(ide, 'index.html'), 'utf8'),
    readChunk: file => readFileSync(join(ide, file), 'utf8')
  })
  assert.equal(existsSync(join(site, 'index.html')), true, 'site landing page must be prerendered')
  assert.equal(
    existsSync(join(site, 'docs/getting-started/introduction.html')),
    true,
    'public docs must be prerendered'
  )
  assert.equal(
    existsSync(join(site, 'world')),
    false,
    'site build must not own world-preview textures'
  )
  assert.equal(
    files(site).some(path => /(?:salp_wasm_[\w.-]+\.wasm|salp-bedrock-[\w.-]+\.bin)$/.test(path)),
    false,
    'site must not ship IDE engines or Bedrock bundles'
  )
  return studios.length
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const count = checkWebBuild(
    resolve(process.argv[2] ?? 'apps/ide/dist'),
    resolve(process.argv[3] ?? 'apps/site/dist')
  )
  console.log(`Independent site/IDE builds and ${count} demand-loaded studio entries passed.`)
}
