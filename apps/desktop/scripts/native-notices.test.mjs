import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vite-plus/test'
import { collectCargoNotices, reachablePackages, rustLibraryNotice } from './native-notices.mjs'
const full =
  'Copyright 2026 Example\nPermission is hereby granted to use, copy, modify and distribute this fixture software, subject to preserving this full permission notice.\n'
function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'salp-native-notices-'))
  try {
    run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
function metadata(root, packages, nodes) {
  return {
    packages: [
      {
        id: 'desktop',
        name: 'salp_desktop',
        version: '1',
        source: null,
        manifest_path: join(root, 'Cargo.toml')
      },
      ...packages
    ],
    resolve: {
      nodes: [
        { id: 'desktop', deps: packages.map(p => ({ pkg: p.id, dep_kinds: [{ kind: null }] })) },
        ...nodes
      ]
    }
  }
}
test('walks runtime/build dependencies and excludes dev-only dependencies', () => {
  const graph = metadata(
    '/fixture',
    [
      { id: 'runtime', name: 'runtime' },
      { id: 'build', name: 'build' },
      { id: 'dev', name: 'dev' }
    ],
    []
  )
  graph.resolve.nodes[0].deps[1].dep_kinds[0].kind = 'build'
  graph.resolve.nodes[0].deps[2].dep_kinds[0].kind = 'dev'
  assert.deepEqual(
    reachablePackages(graph, ['salp_desktop'])
      .map(p => p.name)
      .sort(),
    ['build', 'runtime', 'salp_desktop']
  )
})
test('copies complete native and nested vendor notices and refuses identifier-only archives', () =>
  fixture(root => {
    const directory = join(root, 'crate')
    mkdirSync(join(directory, 'vendor/licenses'), { recursive: true })
    writeFileSync(join(directory, 'LICENSE'), full)
    writeFileSync(join(directory, 'NOTICE'), 'Additional upstream attribution')
    writeFileSync(join(directory, 'vendor/licenses/Apache-2.0.txt'), full + 'Vendor terms')
    const graph = metadata(
      root,
      [
        {
          id: 'crate',
          name: 'example',
          version: '1',
          source: 'registry+fixture',
          manifest_path: join(directory, 'Cargo.toml')
        }
      ],
      []
    )
    const result = collectCargoNotices(graph, { root })
    assert.equal(
      result.notices.find(n => n.id === 'cargo/example@1/NOTICE').text,
      'Additional upstream attribution'
    )
    assert.ok(result.notices.some(n => n.id.endsWith('vendor/licenses/Apache-2.0.txt')))
    rmSync(join(directory, 'vendor'), { recursive: true })
    writeFileSync(join(directory, 'LICENSE'), 'SPDX-License-Identifier: MIT')
    writeFileSync(
      join(directory, 'copying-phase.cc'),
      '// Internal copying implementation\n'.repeat(10)
    )
    assert.throws(() => collectCargoNotices(graph, { root }), /Cannot discover full license terms/)
  }))
test('uses complete exact Git-workspace root notices without treating crate SPDX as full text', () =>
  fixture(root => {
    const upstream = join(root, 'checkout'),
      member = join(upstream, 'crates/example')
    mkdirSync(member, { recursive: true })
    writeFileSync(join(upstream, 'LICENSE'), full)
    const graph = metadata(
      root,
      [
        {
          id: 'crate',
          name: 'example',
          version: '1',
          source: 'git+https://example.invalid/upstream#pinned',
          manifest_path: join(member, 'Cargo.toml')
        }
      ],
      []
    )
    assert.equal(collectCargoNotices(graph, { root }).notices[0].text, full)
  }))
test('preserves readable standard-library notices and refuses missing toolchain documentation', () =>
  fixture(root => {
    const directory = join(root, 'share/doc/rust')
    mkdirSync(directory, { recursive: true })
    writeFileSync(
      join(directory, 'COPYRIGHT-library.html'),
      '<html><body><h1>Rust contributors</h1><pre>Copyright &amp; permission\nA &lt; B</pre></body></html>'
    )
    const notice = rustLibraryNotice(root)
    assert.match(notice.text, /Copyright & permission\nA < B/)
    assert.equal(notice.text.includes('<pre>'), false)
    rmSync(join(directory, 'COPYRIGHT-library.html'))
    assert.throws(() => rustLibraryNotice(root), /standard-library notices are missing/)
  }))
