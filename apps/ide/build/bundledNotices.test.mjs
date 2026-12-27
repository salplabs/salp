import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { test, vi } from 'vite-plus/test'
import * as fs from 'node:fs'
import { sha256 } from '../../desktop/scripts/license-notices.mjs'
import { bundledNotices, collectBundledNotices, KNOWN_NOTICES } from './bundledNotices.mjs'

test('copies complete available package LICENSE/NOTICE text and reports missing material', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-notices-'))
  try {
    writeFileSync(join(root, 'LICENSE'), 'Salp full license\nCopyright Example\n')
    const pkg = join(root, 'node_modules/example')
    mkdirSync(join(pkg, 'licenses'), { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'example', version: '1.0.0' }))
    writeFileSync(join(pkg, 'index.js'), '')
    const license =
      'Permission is granted to use, modify, and redistribute this package for any purpose.\n'
    writeFileSync(join(pkg, 'LICENSE'), license)
    writeFileSync(join(pkg, 'NOTICE'), 'Full attribution text\n')
    writeFileSync(join(pkg, 'licenses/extra.txt'), 'not a named license')
    const payload = collectBundledNotices(root, [join(pkg, 'index.js')], null, { discover: false })
    assert.equal(
      payload.notices.find(item => item.id === 'example@1.0.0/NOTICE').text,
      'Full attribution text\n'
    )
    assert.equal(payload.notices.find(item => item.id === 'example@1.0.0/LICENSE').text, license)
    assert.ok(!payload.missing.includes('example@1.0.0 (full license text)'))
    assert.ok(payload.missing.includes('packages/ui/LICENSE-icons.txt'))
    assert.match(payload.coverage, /browser build does not include native/)
    assert.equal(JSON.stringify(payload).includes(root), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
// A prepared native inventory keeps this offline: discovering the real one
// downloads license texts, which the build itself checks.
test('emits a separate offline asset with the native inventory', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-bundled-'))
  try {
    for (const path of KNOWN_NOTICES) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), `${path} text`)
    }
    writeFileSync(join(root, 'Cargo.lock'), 'version = 4\n')
    const nativeFile = join(root, 'native.json')
    writeFileSync(
      nativeFile,
      JSON.stringify({
        version: 1,
        coverage: 'Native crates.',
        cargoLockSha256: sha256(readFileSync(join(root, 'Cargo.lock'))),
        missing: [],
        packages: [{ name: 'example', version: '1.0.0' }],
        binaries: [],
        notices: [{ id: 'example@1.0.0/LICENSE', text: 'Example crate license' }]
      })
    )
    const emitted = []
    bundledNotices({ root, nativeFile }).generateBundle.call(
      { emitFile: item => emitted.push(item) },
      {},
      { entry: { type: 'chunk', modules: {} } }
    )
    assert.equal(emitted[0].fileName, 'licenses/notices.json')
    const payload = JSON.parse(emitted[0].source)
    assert.equal(payload.version, 1)
    assert.deepEqual(payload.missing, [])
    assert.equal(payload.notices.find(item => item.id === 'LICENSE').text, 'LICENSE text')
    assert.equal(
      payload.notices.find(item => item.id === 'example@1.0.0/LICENSE').text,
      'Example crate license'
    )
    assert.deepEqual(payload.inventory.packages, [{ name: 'example', version: '1.0.0' }])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test.each([
  ['LICENSE.spdx', 'SPDX-License-Identifier: MIT'],
  ['LICENSE', 'SPDX-License-Identifier: MIT'],
  ['LICENSE', ''],
  ['LICENSE', ' '.repeat(100)],
  ...['// ', '# ', '/* '].map(prefix => [
    'LICENSE',
    prefix +
      'SPDX-FileCopyrightText: 2026 Example Developer and Contributors\n' +
      (prefix === '/* ' ? ' * ' : prefix) +
      'SPDX-License-Identifier: MIT' +
      (prefix === '/* ' ? '\n */' : '')
  ]),
  [
    'LICENSE',
    'SPDX-FileCopyrightText: 2026 Example Developer and Contributors\nSPDX-License-Identifier: MIT'
  ],
  ['LICENSE', 'SPDX-License-Identifier: MIT', 'packages/agent-host'],
  ['licenses/notes.txt', 'See package website'],
  ['licenses/MIT.txt', 'SPDX-License-Identifier: ' + 'MIT OR '.repeat(12) + 'MIT']
])('incomplete %s does not establish full license text', (file, text, base = '') => {
  const root = mkdtempSync(join(tmpdir(), 'salp-spdx-'))
  try {
    writeFileSync(join(root, 'LICENSE'), 'Salp root license')
    const pkg = join(root, base, 'node_modules/id-only')
    mkdirSync(join(pkg, 'licenses'), { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'id-only', version: '1' }))
    writeFileSync(join(pkg, 'index.js'), '')
    writeFileSync(join(pkg, file), text)
    assert.ok(
      collectBundledNotices(root, [join(pkg, 'index.js')], null, {
        discover: false
      }).missing.includes('id-only@1 (full license text)')
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('collects drive-qualified Windows module IDs with either separator', async () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-drives-'))
  // Use Windows path semantics and mount the test drive on the temporary fixture.
  const local = path => join(root, win32.relative('C:\\repo', path).replaceAll('\\', '/'))
  vi.resetModules()
  vi.doMock('node:path', () => ({ ...win32, default: win32 }))
  vi.doMock('node:fs', () => ({
    ...fs,
    existsSync: path => fs.existsSync(local(path)),
    readFileSync: (path, encoding) => fs.readFileSync(local(path), encoding),
    readdirSync: path => fs.readdirSync(local(path)),
    lstatSync: path => fs.lstatSync(local(path))
  }))
  try {
    const { collectBundledNotices } = await import('./bundledNotices.mjs')
    for (const name of ['agent', 'vite', 'missing']) {
      const pkg = join(root, 'node_modules', name)
      mkdirSync(pkg, { recursive: true })
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, version: '1' }))
      writeFileSync(join(pkg, 'index.js'), '')
      if (name !== 'missing')
        writeFileSync(
          join(pkg, 'LICENSE'),
          'Permission is granted to use, modify, and redistribute this package for any purpose. ' +
            name
        )
    }
    const result = collectBundledNotices(
      'C:\\repo',
      [
        'C:\\repo\\node_modules\\agent\\index.js',
        'C:/repo/node_modules/vite/index.js?source',
        'C:/repo/node_modules/missing/index.js'
      ],
      null,
      { discover: false }
    )
    assert.deepEqual(
      result.notices.map(item => item.id),
      ['agent@1/LICENSE', 'vite@1/LICENSE']
    )
    assert.deepEqual(
      result.missing.filter(id => id.includes('full license text')),
      ['missing@1 (full license text)']
    )
  } finally {
    vi.doUnmock('node:path')
    vi.doUnmock('node:fs')
    vi.resetModules()
    rmSync(root, { recursive: true, force: true })
  }
})
