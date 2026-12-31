import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vite-plus/test'
import { run } from './commands.mjs'
import { checkPin, releaseData, setData, tagData } from './data.mjs'
import { temporary } from './temporary.mjs'

function dataRepository() {
  const directory = temporary('salp-data-')
  const git = (...args) =>
    run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
      cwd: directory,
      stdio: 'pipe',
      encoding: 'utf8'
    }).stdout.trim()
  const commit = message => {
    git('commit', '--allow-empty', '--message', message)
    return git('rev-parse', 'HEAD')
  }
  git('init', '--initial-branch', 'main')
  return { directory, git, commit }
}

function salp(repository, commit) {
  const root = temporary('salp-pin-')
  writeFileSync(join(root, 'data.json'), JSON.stringify({ repository, commit }))
  return root
}

test('a release takes the newest data once, and reruns keep what it tagged', () => {
  const { directory, git, commit } = dataRepository()
  const first = commit('first')
  assert.equal(releaseData(directory, 'v0.2.0'), first)

  const checkout = join(temporary('salp-data-checkout-'), 'data')
  run('git', ['clone', '-q', directory, checkout], { stdio: 'pipe' })
  assert.equal(tagData(checkout, 'v0.2.0', first), true)
  const second = commit('second')
  assert.equal(releaseData(directory, 'v0.2.0'), first)
  assert.equal(releaseData(directory, 'v0.3.0-beta.1'), second)
  assert.equal(releaseData(directory), second)

  assert.equal(tagData(checkout, 'v0.2.0', first), false)
  assert.throws(() => tagData(checkout, 'v0.2.0', second), /v0\.2\.0 is/)
  assert.equal(git('rev-parse', 'v0.2.0'), first)
  assert.throws(() => tagData(checkout, 'v0.2.1-nightly.202612310000', second), /Nightly/)

  // Older data for a patch, tagged by hand.
  git('tag', '--annotate', '--message', 'patch', 'v0.2.1', first)
  assert.equal(releaseData(directory, 'v0.2.1'), first)
})

test('setting the commit keeps the repository and refuses a short ID', () => {
  const root = salp('https://example.com/data', 'a'.repeat(40))
  setData('b'.repeat(40), root)
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'data.json'), 'utf8')), {
    repository: 'https://example.com/data',
    commit: 'b'.repeat(40)
  })
  assert.throws(() => setData('main', root), /full commit ID/)
})

test('the pin has to be on main of the data', () => {
  const { directory, git, commit } = dataRepository()
  const merged = commit('merged')
  commit('newer')
  assert.equal(checkPin(salp(directory, merged)), merged)
  git('switch', '--create', 'change')
  assert.throws(() => checkPin(salp(directory, commit('open'))), /not on main/)
  assert.throws(() => checkPin(salp(directory, '0'.repeat(40))), /not on main/)
})
