import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vite-plus/test'

// Lint rejects host imports in editor sources; this guards the declared package graph,
// including aliases and transitive workspace dependencies.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const SECTIONS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']

function workspaceManifests(directory = root) {
  const manifests = new Map()
  for (const folder of ['apps', 'packages']) {
    for (const name of readdirSync(join(directory, folder)).sort()) {
      const path = join(directory, folder, name, 'package.json')
      if (!existsSync(path)) continue
      const data = JSON.parse(readFileSync(path, 'utf8'))
      manifests.set(data.name, { folder, directory: name, data })
    }
  }
  return manifests
}

function editorPackageViolations(manifests) {
  const byDirectory = new Map(
    [...manifests].map(([name, { folder, directory }]) => [`${folder}/${directory}`, name])
  )
  const dependencies = ({ folder, data }) =>
    SECTIONS.flatMap(section =>
      Object.entries(data[section] ?? {}).map(([name, spec]) => {
        const local = /^(?:workspace:|link:|file:)\.\.\/([^/]+)\/?$/.exec(String(spec))
        if (local) return byDirectory.get(`${folder}/${local[1]}`) ?? name
        const alias = /^(?:workspace:|npm:)(@[^/]+\/[^@]+|[^@]+)/.exec(String(spec))
        return alias && manifests.has(alias[1]) ? alias[1] : name
      })
    )
  const violations = []
  for (const [name, { folder, directory }] of manifests) {
    if (folder !== 'packages' || !directory.startsWith('editor-')) continue
    const pending = [[name]]
    const visited = new Set()
    while (pending.length) {
      const chain = pending.pop()
      const current = chain.at(-1)
      if (visited.has(current)) continue
      visited.add(current)
      const manifest = manifests.get(current)
      if (
        current === '@salplabs/ide-runtime' ||
        current === '@salplabs/ide-core' ||
        manifest?.folder === 'apps'
      ) {
        violations.push(`editor model dependency reaches the IDE host: ${chain.join(' -> ')}`)
        continue
      }
      if (manifest)
        for (const dependency of dependencies(manifest).sort()) pending.push([...chain, dependency])
    }
  }
  return violations.sort()
}

const manifest = (folder, directory, data) => [data.name, { folder, directory, data }]

test('editor packages never depend on the IDE runtime, host registration or applications', () => {
  assert.deepEqual(editorPackageViolations(workspaceManifests()), [])
})

test('editor package graph follows workspace aliases and local links transitively', () => {
  const manifests = new Map([
    manifest('packages', 'ide-core', { name: '@salplabs/ide-core' }),
    manifest('packages', 'protocol', { name: '@salplabs/protocol' }),
    manifest('packages', 'helper', {
      name: '@salplabs/helper',
      dependencies: { registration: 'workspace:@salplabs/ide-core@*' }
    }),
    manifest('packages', 'editor-alias', {
      name: '@salplabs/editor-alias',
      dependencies: { '@salplabs/helper': 'workspace:*' }
    }),
    manifest('packages', 'editor-link', {
      name: '@salplabs/editor-link',
      devDependencies: { registration: 'link:../ide-core' }
    }),
    manifest('packages', 'editor-clean', {
      name: '@salplabs/editor-clean',
      dependencies: { '@salplabs/protocol': 'workspace:*', 'solid-js': '2.0.0' }
    })
  ])
  assert.deepEqual(editorPackageViolations(manifests), [
    'editor model dependency reaches the IDE host: @salplabs/editor-alias -> @salplabs/helper -> @salplabs/ide-core',
    'editor model dependency reaches the IDE host: @salplabs/editor-link -> @salplabs/ide-core'
  ])
})
