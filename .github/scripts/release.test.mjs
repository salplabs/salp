import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { temporary } from './temporary.mjs'
import { join } from 'node:path'
import { test } from 'vite-plus/test'
import { desktopAssets } from './package-desktop.mjs'
import { CHANNEL_MARKER, channelNotes, prunedTags, publishChannel } from './publish-channel.mjs'
import {
  checkTag,
  checksums,
  compareVersions,
  extensionVersion,
  isLatest,
  isOnWeb,
  nightlyVersion,
  releaseChannel,
  setVersion,
  updaterManifest
} from './release.mjs'

function writeDesktopVersion(root, version) {
  mkdirSync(join(root, 'apps/desktop/src-tauri'), { recursive: true })
  writeFileSync(join(root, 'apps/desktop/src-tauri/tauri.conf.json'), JSON.stringify({ version }))
}

function writeVscodeVersion(root, version) {
  mkdirSync(join(root, 'apps/vscode'), { recursive: true })
  writeFileSync(join(root, 'apps/vscode/package.json'), JSON.stringify({ version }))
}

test('release metadata rejects a mismatched tag and hashes the staged archives', () => {
  const root = temporary('salp-release-')
  writeFileSync(join(root, 'Cargo.toml'), '[workspace.package]\nversion="1.2.3"\n')
  writeDesktopVersion(root, '1.2.3')
  writeVscodeVersion(root, '1.2.2')
  assert.throws(() => checkTag('v1.2.3', root), /VS Code version 1.2.2/)
  writeVscodeVersion(root, '1.2.3')
  assert.equal(checkTag('v1.2.3', root), '1.2.3')
  assert.throws(() => checkTag('v1.2.4', root), /differs/)
  writeDesktopVersion(root, '1.2.2')
  assert.throws(() => checkTag('v1.2.3', root), /Desktop version 1.2.2/)
  assert.throws(() => checksums(root), /No CLI archives/)
  writeFileSync(join(root, 'salp-ide-darwin-aarch64.app.tar.gz'), 'desktop bytes')
  assert.throws(() => checksums(root), /No CLI archives/)
  writeFileSync(join(root, 'salp-ide-darwin-aarch64.app.tar.gz.sig'), 'signature')
  writeFileSync(join(root, 'salp-test.tar.gz'), 'archive bytes')
  const hash = bytes => createHash('sha256').update(bytes).digest('hex')
  const expected = `${hash('desktop bytes')}  salp-ide-darwin-aarch64.app.tar.gz\n${hash('archive bytes')}  salp-test.tar.gz\n`
  assert.equal(checksums(root), expected)
  assert.equal(readFileSync(join(root, 'SHA256SUMS'), 'utf8'), expected)
})

test('updater manifest maps signed desktop assets to every updater target', () => {
  const root = temporary('salp-release-')
  assert.throws(
    () => updaterManifest(root, { version: '1.2.3', repository: 'salplabs/salp' }),
    /No signed desktop bundles/
  )
  for (const name of [
    'salp-ide-darwin-aarch64.app.tar.gz',
    'salp-ide-linux-x86_64.AppImage',
    'salp-ide-linux-x86_64.deb',
    'salp-ide-windows-x86_64-setup.exe'
  ]) {
    writeFileSync(join(root, name), 'bundle')
    writeFileSync(join(root, `${name}.sig`), `sig:${name}\n`)
  }
  writeFileSync(join(root, 'salp-ide-darwin-aarch64.dmg'), 'installer only')
  const manifest = updaterManifest(root, {
    version: '1.2.3',
    repository: 'salplabs/salp',
    pubDate: new Date('2026-01-02T03:04:05Z')
  })
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'latest.json'), 'utf8')), manifest)
  assert.equal(manifest.pub_date, '2026-01-02T03:04:05.000Z')
  assert.deepEqual(Object.keys(manifest.platforms).sort(), [
    'darwin-aarch64',
    'darwin-aarch64-app',
    'linux-x86_64',
    'linux-x86_64-appimage',
    'linux-x86_64-deb',
    'windows-x86_64',
    'windows-x86_64-nsis'
  ])
  assert.deepEqual(manifest.platforms['windows-x86_64'], {
    signature: 'sig:salp-ide-windows-x86_64-setup.exe',
    url: 'https://github.com/salplabs/salp/releases/download/v1.2.3/salp-ide-windows-x86_64-setup.exe'
  })
})

test('desktop packaging requires one signed bundle per updater format', () => {
  const root = temporary('salp-release-')
  mkdirSync(join(root, 'nsis'))
  assert.throws(() => desktopAssets('windows-x86_64', root), /found 0/)
  writeFileSync(join(root, 'nsis/Salp IDE_1.2.3_x64-setup.exe'), 'installer')
  assert.throws(() => desktopAssets('windows-x86_64', root), /Missing updater signature/)
  writeFileSync(join(root, 'nsis/Salp IDE_1.2.3_x64-setup.exe.sig'), 'signature')
  assert.deepEqual(desktopAssets('windows-x86_64', root), [
    {
      from: join(root, 'nsis/Salp IDE_1.2.3_x64-setup.exe'),
      to: 'salp-ide-windows-x86_64-setup.exe'
    },
    {
      from: join(root, 'nsis/Salp IDE_1.2.3_x64-setup.exe.sig'),
      to: 'salp-ide-windows-x86_64-setup.exe.sig'
    }
  ])
})

test('release tags map to update channels and prerelease versions', () => {
  assert.equal(releaseChannel('v1.2.3'), 'stable')
  assert.equal(releaseChannel('v1.2.3-alpha.1'), 'beta')
  assert.equal(releaseChannel('v1.2.3-beta.1'), 'beta')
  assert.equal(releaseChannel('v1.2.3-rc.2'), 'beta')
  assert.equal(releaseChannel('v1.2.3-nightly.202611220300'), 'nightly')
  for (const tag of ['1.2.3', 'v1.2', 'v1.2.3-gamma.1', 'v1.2.3-beta', undefined])
    assert.throws(() => releaseChannel(tag), /is not/)
  const tags = ['v1.9.0', 'v1.10.0', 'v2.0.0-beta.1', 'other']
  assert.equal(isLatest('v1.10.0', tags), true)
  assert.equal(isLatest('v1.11.0', tags), true)
  assert.equal(isLatest('v1.9.1', tags), false)
  assert.equal(isLatest('v2.0.0-beta.1', tags), false)
  // The websites take prereleases only until there is a stable release.
  const early = ['v0.1.0-alpha.1', 'v0.1.0-alpha.2', 'channel-beta']
  assert.equal(isOnWeb('v0.1.0-alpha.2', early), true)
  assert.equal(isOnWeb('v0.1.0-alpha.1', early), false)
  assert.equal(isOnWeb('v0.1.0', early), true)
  assert.equal(isOnWeb('v2.0.0-beta.1', tags), false)
  assert.equal(isOnWeb('v1.10.0', tags), true)
  const date = new Date('2026-11-22T03:04:05Z')
  assert.equal(nightlyVersion('0.2.0', false, date), '0.2.0-nightly.202611220304')
  assert.equal(nightlyVersion('0.2.0', true, date), '0.2.1-nightly.202611220304')
  assert.equal(nightlyVersion('0.3.0-beta.1', false, date), '0.3.0-nightly.202611220304')
  const root = temporary('salp-release-')
  writeFileSync(
    join(root, 'Cargo.toml'),
    '[workspace]\nmembers = []\n\n[workspace.package]\nversion = "1.2.3"\nedition = "2021"\n\n[workspace.dependencies]\nserde = { version = "1" }\n'
  )
  writeDesktopVersion(root, '1.2.3')
  writeVscodeVersion(root, '1.2.3')
  setVersion('1.2.4-nightly.202611220304', root)
  const extension = JSON.parse(readFileSync(join(root, 'apps/vscode/package.json'), 'utf8'))
  assert.equal(extension.version, '1.2.20261122')
  assert.equal(checkTag('v1.2.4-nightly.202611220304', root), '1.2.4-nightly.202611220304')
  assert.match(readFileSync(join(root, 'Cargo.toml'), 'utf8'), /serde = \{ version = "1" \}/)
  assert.throws(() => setVersion('1.2.4-gamma.1', root), /is not/)
})

test('versions sort like SemVer, and the extension has plain ones', () => {
  const sorted = [
    'v0.9.0',
    'v0.10.0-alpha.3',
    'v0.10.0-beta.2',
    'v0.10.0-beta.10',
    'v0.10.0-rc.1',
    'v0.10.0',
    'v0.10.1'
  ]
  assert.deepEqual([...sorted].reverse().sort(compareVersions), sorted)
  assert.equal(extensionVersion('1.2.3'), '1.2.3')
  assert.equal(extensionVersion('1.3.0-alpha.1'), '1.3.10001')
  assert.equal(extensionVersion('1.3.0-beta.12'), '1.3.20012')
  assert.equal(extensionVersion('1.3.2-rc.1'), '1.3.230001')
  assert.equal(extensionVersion('1.3.0-nightly.202701010300'), '1.3.20270101')
  assert.throws(() => extensionVersion('1.3.0-alpha.10000'), /above 9999/)
})

test('channel releases record their commit and prune only older nightlies', () => {
  const notes = channelNotes('nightly', 'v1.2.4-nightly.2', 'abc123', 'def456')
  assert.match(notes, /currently v1\.2\.4-nightly\.2/)
  assert.ok(notes.endsWith(`${CHANNEL_MARKER}abc123 with data commit def456.`))
  const tags = [
    'v1.2.4-nightly.3',
    'channel-nightly',
    'v1.2.3',
    'v1.2.4-nightly.2',
    'v1.2.4-beta.1',
    'v1.2.4-nightly.1'
  ]
  assert.deepEqual(prunedTags(tags, 'nightly', 2), ['v1.2.4-nightly.1'])
  assert.deepEqual(prunedTags(tags, 'nightly', 7), [])
})

test('nightlies mark a commit as delivered only after the manifest upload succeeds', () => {
  const values = {
    channel: 'nightly',
    commit: 'abc',
    data: 'def',
    tag: 'v1.0.0-nightly.1',
    directory: temporary('salp-channel-')
  }
  for (const existing of [false, true]) {
    let notes = existing ? 'previous release' : undefined
    let fail = true
    const gh = (_, action, tag, ...args) => {
      assert.equal(tag, 'channel-nightly')
      if (action === 'view' && !notes) throw new Error('not found')
      if (action === 'create') assert.equal(notes, undefined)
      if (action === 'create' || action === 'edit') notes = args[args.indexOf('--notes') + 1]
      if (action === 'upload' && fail) throw new Error('upload failed')
    }
    assert.throws(() => publishChannel(values, gh), /upload failed/)
    assert.ok(!notes?.includes(CHANNEL_MARKER))
    fail = false
    publishChannel(values, gh)
    assert.equal(notes, channelNotes('nightly', values.tag, 'abc', 'def'))
  }
})
