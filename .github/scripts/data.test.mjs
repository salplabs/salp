import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vite-plus/test'
import { ROOT, run } from './commands.mjs'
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
  const root = salp(directory, '0'.repeat(40))
  assert.equal(releaseData('v0.2.0', ['v0.1.0', 'v0.2.0'], root), first)

  const checkout = join(temporary('salp-data-checkout-'), 'data')
  run('git', ['clone', '-q', directory, checkout], { stdio: 'pipe' })
  assert.equal(tagData(checkout, 'v0.2.0', first), true)
  const second = commit('second')
  assert.equal(releaseData('v0.2.0', ['v0.2.0'], root), first)
  assert.equal(releaseData('v0.3.0-beta.1', ['v0.2.0'], root), second)
  assert.equal(releaseData(undefined, undefined, root), second)

  assert.equal(tagData(checkout, 'v0.2.0', first), false)
  assert.throws(() => tagData(checkout, 'v0.2.0', second), /v0\.2\.0 is/)
  assert.equal(git('rev-parse', 'v0.2.0'), first)
  assert.throws(() => tagData(checkout, 'v0.2.1-nightly.202612310000', second), /Nightly/)
})

test('a patch of an older version takes the data it pins, unless the data has its tag', () => {
  const { directory, git, commit } = dataRepository()
  const [older, pinned, newest] = ['older', 'pinned', 'newest'].map(commit)
  const root = salp(directory, pinned)
  const released = ['v0.14.2', 'v0.15.0']
  assert.equal(releaseData('v0.14.3', released, root), pinned)
  assert.equal(releaseData('v0.14.3-rc.1', released, root), pinned)
  assert.equal(releaseData('v0.15.1', released, root), newest)
  git('tag', '--annotate', '--message', 'patch', 'v0.14.3', older)
  assert.equal(releaseData('v0.14.3', released, root), older)
})

test('tagging reaches the data with the key of its checkout', () => {
  const { directory, git, commit } = dataRepository()
  const first = commit('first')
  const checkout = join(temporary('salp-data-checkout-'), 'data')
  run('git', ['clone', '-q', directory, checkout], { stdio: 'pipe' })
  // Stands in for `ssh` with a deploy key: it runs what Git asks the host for.
  const ssh = join(temporary('salp-data-ssh-'), 'ssh.sh')
  writeFileSync(ssh, 'for command; do :; done\neval "$command"\n')
  for (const [name, value] of [
    ['remote.origin.url', `git@data.invalid:${directory}`],
    ['core.sshCommand', `sh '${ssh}'`],
    ['ssh.variant', 'simple']
  ])
    run('git', ['config', name, value], { cwd: checkout, stdio: 'pipe' })
  assert.equal(tagData(checkout, 'v0.2.0', first), true)
  assert.equal(git('rev-parse', 'v0.2.0'), first)
  assert.equal(tagData(checkout, 'v0.2.0', first), false)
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

test('a release gets the data before it builds a web app that needs it', () => {
  const read = path => readFileSync(join(ROOT, path), 'utf8')
  const apps = Array.from(
    read('.github/workflows/release.yml').matchAll(/package: (\S+)\n\s+build: (\S+)/g),
    ([, folder, script]) => ({ folder, script, ...JSON.parse(read(`${folder}/package.json`)) })
  )
  const users = apps.filter(
    app => app.dependencies?.['@salplabs/data'] ?? app.devDependencies?.['@salplabs/data']
  )
  assert.deepEqual(users.map(app => app.folder).sort(), ['apps/ide', 'apps/site'])
  // Building the engines runs the data compiler, which links the data.
  for (const { folder, script, scripts } of users)
    assert.match(scripts[script], /^(cargo bedrock-data|pnpm -C \S+\/salp-wasm build)/, folder)
})
