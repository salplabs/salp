import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vite-plus/test'
import {
  changes,
  checkTitle,
  entry,
  previousTag,
  productChangelog,
  releaseNotes,
  written
} from './changelog.mjs'
import { run } from './commands.mjs'
import { temporary } from './temporary.mjs'

test('a commit goes to the product of its scope, or else of most of its files', () => {
  const product = (title, ...files) => entry({ title, files })?.product
  assert.equal(product('perf(pegea): draw less', 'apps/ide/a.ts', 'apps/ide/b.ts'), 'Pegea')
  assert.equal(product('fix(lsp): keep replies'), 'Language server')
  assert.equal(
    product('feat: show it', 'crates/cli/src/a.rs', 'apps/vscode/b.ts', 'apps/vscode/c.ts'),
    'VS Code'
  )
  assert.equal(
    product('feat(backend): add it', 'crates/cli/src/main.rs', 'docs/cli.md'),
    'CLI and builds'
  )
  assert.equal(product('fix(ui): align it', 'packages/ui/src/a.ts'), 'App')
  assert.equal(product('fix: pin it', 'rust-toolchain.toml'), 'Other')
  // The website and CI have no release, and some types change nothing for users.
  for (const title of [
    'feat(site): add a page',
    'fix(ci): retry',
    'refactor(ide): move it',
    'Merge it'
  ])
    assert.equal(product(title, 'apps/ide/a.ts'), undefined, title)
  assert.equal(product('refactor(ide)!: drop old projects'), 'App')
})

test('changes list breaking ones first and hide empty products', () => {
  const commits = [
    { title: 'fix(ide): keep the tab (#2)' },
    { title: 'feat(ide): add a tab (#1)' },
    { title: 'upd(ide)!: rename tabs (#3)' },
    { title: 'perf(pegea): type faster (#4)' },
    { title: 'docs(ide): explain tabs (#5)' }
  ]
  assert.equal(
    changes(commits),
    [
      '### App\n',
      '- **Breaking:** **Changed:** rename tabs (#3)',
      '- **New:** add a tab (#1)',
      '- **Fixed:** keep the tab (#2)\n',
      '### Pegea\n',
      '- **Faster:** type faster (#4)'
    ].join('\n')
  )
  assert.equal(changes(commits, ['Pegea']), '- **Faster:** type faster (#4)')
})

test('each channel counts its changes from the right release', () => {
  const tags = [
    'v0.9.0',
    'v0.10.0',
    'v0.10.1-nightly.202701010300',
    'v0.11.0-beta.1',
    'channel-beta'
  ]
  assert.equal(previousTag('v0.11.0', tags), 'v0.10.0')
  assert.equal(previousTag('v0.11.0-beta.2', tags), 'v0.11.0-beta.1')
  assert.equal(previousTag('v0.11.0-beta.1', tags), 'v0.10.0')
  assert.equal(previousTag('v0.10.1-nightly.202701020300', tags), 'v0.10.1-nightly.202701010300')
  assert.equal(previousTag('v0.9.1', tags), 'v0.9.0')
  assert.equal(previousTag('v0.9.0', tags), undefined)
})

test('titles that would be missing from the changelog are rejected', () => {
  for (const title of ['fix: a', 'upd(ide): a', 'chore(deps): bump a from 1 to 2', 'feat(ide)!: a'])
    checkTitle(title)
  for (const title of ['Fix the tab', 'fix:', 'feature: a', 'fix(ide) a', ''])
    assert.throws(() => checkTitle(title), /is not like/)
})

test('releases and products get their history and what was written by hand', () => {
  const root = temporary('salp-changelog-')
  const git = (...args) =>
    run('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], {
      cwd: root,
      stdio: 'pipe'
    })
  const commit = title => git('commit', '--allow-empty', '--message', title)
  git('init', '--initial-branch=main')
  mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'docs/release-notice.md'), 'The notice.\n')
  writeFileSync(join(root, 'CHANGELOG.md'), '# Changelog\n\n## 0.1.0 (unreleased)\n\nHello.\n')
  git('add', '.')
  commit('feat(pegea): start')
  assert.equal(releaseNotes('v0.1.0', root), 'Hello.\n\nThe notice.')
  assert.equal(releaseNotes('v0.1.0-alpha.1', root), 'Hello.\n\nThe notice.')
  git('tag', 'v0.1.0')
  commit('fix(pegea): keep the caret')
  commit('fix(ide): keep the tab')
  git('tag', 'v0.2.0')
  commit('docs: explain it')
  assert.equal(
    releaseNotes('v0.2.0', root),
    '## Changes since v0.1.0\n\n### App\n\n- **Fixed:** keep the tab\n\n### Pegea\n\n- **Fixed:** keep the caret\n\nThe notice.'
  )
  assert.equal(
    productChangelog('Pegea', '0.2.1', { root }),
    '# Changelog\n\n## 0.2.1\n\nNo changes.\n\n## 0.2.0\n\n- **Fixed:** keep the caret\n\n## 0.1.0\n\nThe first release.\n'
  )
  // A nightly of the extension has a version of its own.
  const label = '0.2.20270101'
  const file = join(root, 'CHANGELOG.md')
  const nightly = productChangelog('VS Code', '0.2.1-nightly.202701010300', { file, label, root })
  assert.match(nightly, /^# Changelog\n\n## 0\.2\.20270101\n\nNo changes\.\n\n## 0\.2\.0\n/)
  assert.ok(nightly.endsWith('## 0.1.0 (unreleased)\n\nHello.\n'))
  assert.equal(written(readFileSync(file, 'utf8'), '0.1'), '')
})
