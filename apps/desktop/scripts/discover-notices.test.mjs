import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'vite-plus/test'
import { cachedText, declaredNotices, githubNotices, legalCacheDir } from './discover-notices.mjs'
import { sha256 } from './license-notices.mjs'

function cache(root, url, text) {
  const path = join(root, 'target/legal/cache', sha256(url) + '.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ url, text, sha256: sha256(text) }))
  return path
}
test('uses cached full text offline and rejects missing or changed material', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-discovery-'))
  const previous = process.env.SALP_LICENSES_OFFLINE
  try {
    process.env.SALP_LICENSES_OFFLINE = '1'
    const url = 'https://example.invalid/LICENSE',
      text = 'Upstream full license'
    const path = cache(root, url, text)
    assert.equal(cachedText(root, url), text)
    assert.throws(() => cachedText(root, url + '-missing'), /cache miss while offline/)
    const changed = JSON.parse(readFileSync(path, 'utf8'))
    changed.text += 'changed'
    writeFileSync(path, JSON.stringify(changed))
    assert.throws(() => cachedText(root, url), /Changed cached license/)
  } finally {
    if (previous === undefined) delete process.env.SALP_LICENSES_OFFLINE
    else process.env.SALP_LICENSES_OFFLINE = previous
    rmSync(root, { recursive: true, force: true })
  }
})
test('discovers root and nested license texts at the exact upstream revision', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-discovery-'))
  try {
    const revision = 'a'.repeat(40),
      nested = 'b'.repeat(40)
    const license =
      'Copyright Example. Permission is hereby granted to use and distribute this software with this full notice.\n'
    cache(
      root,
      `https://api.github.com/repos/example/library/git/trees/${revision}`,
      JSON.stringify({
        tree: [
          { type: 'blob', path: 'NOTICE' },
          { type: 'tree', path: 'LICENSES', sha: nested },
          { type: 'blob', path: 'index.js' }
        ]
      })
    )
    cache(
      root,
      `https://api.github.com/repos/example/library/git/trees/${nested}`,
      JSON.stringify({ tree: [{ type: 'blob', path: 'LICENSE-MIT' }] })
    )
    cache(
      root,
      `https://raw.githubusercontent.com/example/library/${revision}/NOTICE`,
      'Upstream attribution'
    )
    cache(
      root,
      `https://raw.githubusercontent.com/example/library/${revision}/LICENSES/LICENSE-MIT`,
      license
    )
    const result = githubNotices(root, 'git+https://github.com/example/library.git', revision)
    assert.equal(result.length, 2)
    assert.equal(result.find(file => file.full).text, license)
    assert.ok(result.every(file => file.source.includes(revision)))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('preserves publisher declarations with complete texts for legacy Cargo license expressions', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-discovery-'))
  try {
    const manifest = join(root, 'Cargo.toml')
    writeFileSync(manifest, '[package]\nname = "fixture"\nlicense = "Apache-2.0/MIT"\n')
    for (const id of ['Apache-2.0', 'MIT'])
      cache(
        root,
        `https://raw.githubusercontent.com/spdx/license-list-data/v3.27.0/text/${id}.txt`,
        `Complete ${id} permission text`
      )
    const notices = declaredNotices(root, {
      name: 'fixture',
      version: '1',
      license: 'Apache-2.0/MIT',
      authors: ['Declared Author'],
      source: 'registry+fixture',
      manifest_path: manifest
    })
    assert.equal(notices.filter(file => file.full).length, 2)
    assert.match(notices.at(-1).text, /Declared authors: Declared Author/)
    assert.match(notices.at(-1).text, /license = "Apache-2.0\/MIT"/)
    assert.throws(
      () => declaredNotices(root, { name: 'fixture', version: '1', license: 'MIT WITH' }),
      /Cannot discover full license terms/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('includes the text of a declared license exception', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-discovery-'))
  try {
    const manifest = join(root, 'Cargo.toml')
    writeFileSync(
      manifest,
      '[package]\nname = "fixture"\nlicense = "Apache-2.0 WITH LLVM-exception"\n'
    )
    for (const id of ['Apache-2.0', 'LLVM-exception'])
      cache(
        root,
        `https://raw.githubusercontent.com/spdx/license-list-data/v3.27.0/text/${id}.txt`,
        `Complete ${id} text`
      )
    const notices = declaredNotices(root, {
      name: 'fixture',
      version: '1',
      license: 'Apache-2.0 WITH LLVM-exception',
      source: 'registry+fixture',
      manifest_path: manifest
    })
    assert.deepEqual(
      notices.filter(file => file.full).map(file => file.name),
      ['LICENSE-Apache-2.0.txt', 'LICENSE-LLVM-exception.txt']
    )
    assert.match(notices.at(-1).text, /Declared license: Apache-2.0 WITH LLVM-exception/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('shares one cache across worktrees of a checkout unless overridden', () => {
  const main = mkdtempSync(join(tmpdir(), 'salp-discovery-'))
  const previous = process.env.SALP_LICENSES_CACHE
  try {
    delete process.env.SALP_LICENSES_CACHE
    const git = (...args) => execFileSync('git', args, { cwd: main, stdio: 'ignore' })
    git('init', '-q')
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init')
    git('worktree', 'add', '-q', join(main, 'wt'))
    const shared = join(realpathSync(main), 'target/legal/cache')
    assert.equal(legalCacheDir(join(main, 'wt')), shared)
    assert.equal(legalCacheDir(main), shared)
    process.env.SALP_LICENSES_CACHE = join(main, 'custom')
    assert.equal(legalCacheDir(join(main, 'wt')), join(main, 'custom'))
  } finally {
    if (previous === undefined) delete process.env.SALP_LICENSES_CACHE
    else process.env.SALP_LICENSES_CACHE = previous
    rmSync(main, { recursive: true, force: true })
  }
})
