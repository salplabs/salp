import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vite-plus/test'
import { run } from './commands.mjs'
import { copyActions, publishActions } from './publish-actions.mjs'
import { temporary } from './temporary.mjs'

const FOLDERS = ['assets', 'build', 'dist', 'images', 'preview', 'release', 'setup', 'src', 'page']

function fixture() {
  const root = temporary('salp-actions-')
  const source = join(root, 'packages/actions')
  for (const folder of FOLDERS) {
    mkdirSync(join(source, folder), { recursive: true })
    writeFileSync(join(source, folder, 'file'), folder)
  }
  writeFileSync(join(source, 'README.md'), 'one')
  writeFileSync(join(root, 'LICENSE'), 'license')
  const remote = temporary('salp-actions-remote-')
  const checkout = temporary('salp-actions-checkout-')
  const git = (cwd, ...args) =>
    run('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).stdout.trim()
  git(remote, 'init', '--bare', '--initial-branch=main')
  git(checkout, 'init', '--initial-branch=main')
  git(checkout, 'remote', 'add', 'origin', remote)
  return { root, source, remote, checkout, git }
}

test('the actions repository becomes a tagged copy of the release', () => {
  const { root, source, remote, checkout, git } = fixture()
  assert.throws(() => copyActions(checkout, root), /packages\/actions build/)
  writeFileSync(join(source, 'dist/visuals.js'), 'page')
  assert.throws(() => copyActions(source, root), /not a Git checkout/)
  assert.throws(() => publishActions(checkout, 'v1.2.0-nightly.1', root), /Nightly/)

  writeFileSync(join(checkout, 'stale'), 'from an earlier release')
  assert.equal(publishActions(checkout, 'v1.2.0', root), true)
  const files = git(remote, 'ls-tree', '-r', '--name-only', 'v1.2.0').split('\n')
  assert.ok(files.includes('LICENSE') && files.includes('dist/visuals.js'))
  assert.ok(!files.includes('stale') && !files.includes('page/file'))
  assert.equal(git(remote, 'rev-parse', 'main'), git(remote, 'rev-parse', 'v1.2.0'))

  // A rerun leaves the release alone, and a release without changes only adds its tag.
  const first = git(remote, 'rev-parse', 'main')
  writeFileSync(join(source, 'README.md'), 'two')
  assert.equal(publishActions(checkout, 'v1.2.0', root), false)
  assert.equal(git(remote, 'rev-parse', 'main'), first)
  assert.equal(publishActions(checkout, 'v1.3.0', root), true)
  assert.equal(git(remote, 'show', 'v1.3.0:README.md'), 'two')
  assert.equal(publishActions(checkout, 'v1.3.1', root), true)
  assert.equal(git(remote, 'rev-parse', 'v1.3.1'), git(remote, 'rev-parse', 'v1.3.0'))
  assert.equal(readFileSync(join(checkout, 'README.md'), 'utf8'), 'two')
  assert.ok(!existsSync(join(checkout, 'page')))
})

test('main follows the prereleases until there is a stable release', () => {
  const { root, source, remote, checkout, git } = fixture()
  writeFileSync(join(source, 'dist/visuals.js'), 'page')
  for (const tag of ['v0.1.0-alpha.1', 'v0.1.0-alpha.2', 'v0.1.0']) {
    writeFileSync(join(source, 'README.md'), tag)
    assert.equal(publishActions(checkout, tag, root), true)
    assert.equal(git(remote, 'show', 'main:README.md'), tag)
  }
})

test('a prerelease gets a tag, but main stays at the stable release', () => {
  const { root, source, remote, checkout, git } = fixture()
  writeFileSync(join(source, 'dist/visuals.js'), 'page')
  publishActions(checkout, 'v1.2.0', root)
  const stable = git(remote, 'rev-parse', 'main')

  // Each release job starts from a new checkout of main.
  const fresh = temporary('salp-actions-fresh-')
  git(fresh, 'clone', remote, '.')
  writeFileSync(join(source, 'README.md'), 'beta')
  assert.equal(publishActions(fresh, 'v1.3.0-beta.1', root), true)
  assert.equal(git(remote, 'show', 'v1.3.0-beta.1:README.md'), 'beta')
  assert.equal(git(remote, 'rev-parse', 'main'), stable)
  assert.equal(publishActions(fresh, 'v1.3.0-beta.1', root), false)

  assert.equal(publishActions(checkout, 'v1.3.0', root), true)
  assert.equal(git(remote, 'show', 'main:README.md'), 'beta')
  assert.equal(git(remote, 'rev-parse', 'main~1'), stable)
})

test('a patch for an older version leaves main at the newer one', () => {
  const { root, source, remote, checkout, git } = fixture()
  writeFileSync(join(source, 'dist/visuals.js'), 'page')
  publishActions(checkout, 'v1.10.0', root)
  const latest = git(remote, 'rev-parse', 'main')
  writeFileSync(join(source, 'README.md'), 'patch')
  assert.equal(publishActions(checkout, 'v1.9.1', root), true)
  assert.equal(git(remote, 'show', 'v1.9.1:README.md'), 'patch')
  assert.equal(git(remote, 'rev-parse', 'main'), latest)
})
