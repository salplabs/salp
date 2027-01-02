import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import JSZip from 'jszip'
import { serverVersionWarning } from '../src/server.ts'
import config from '../vite.config.ts'
import manifest from '../package.json' with { type: 'json' }
import assert from 'node:assert/strict'
import { onTestFinished, test, vi } from 'vite-plus/test'
import { PLATFORMS } from '../../../.github/scripts/package-cli.mjs'
import { binaryTarget, cliVersion, filename, isPreRelease, targets } from './artifact.mjs'

test('the extension expects the CLI version shipped in its platform package', () => {
  vi.stubGlobal('__SALP_CLI_VERSION__', JSON.parse(config.define.__SALP_CLI_VERSION__))
  onTestFinished(() => vi.unstubAllGlobals())
  assert.equal(serverVersionWarning(cliVersion), undefined)
  assert.equal(serverVersionWarning(undefined), undefined)
  assert.match(serverVersionWarning('0.0.0-custom'), /0\.0\.0-custom differs/)
})

test('a release builds the CLI of every published target exactly once', async () => {
  const workflow = await readFile(
    new URL('../../../.github/workflows/packages.yml', import.meta.url),
    'utf8'
  )
  const builds = Array.from(
    workflow.matchAll(/\basset: ([\w-]+), products: CLI\b/g),
    match => match[1]
  )
  assert.deepEqual(builds.sort(), targets.map(target => PLATFORMS[target]).sort())
})

function headers() {
  const pe = Buffer.alloc(128)
  pe.write('MZ')
  pe.writeUInt32LE(80, 60)
  pe.write('PE', 80)
  pe.writeUInt16LE(0x8664, 84)
  const elf = Buffer.alloc(64)
  elf.writeUInt32BE(0x7f454c46)
  elf[4] = 2
  elf[5] = 1
  elf.writeUInt16LE(62, 18)
  const mac = cpu => {
    const buffer = Buffer.alloc(32)
    buffer.writeUInt32LE(0xfeedfacf)
    buffer.writeUInt32LE(cpu, 4)
    return buffer
  }
  return [pe, elf, mac(0x0100000c), mac(0x01000007)]
}

test('distinguishes native release targets and rejects mismatched headers', () => {
  const binaries = headers()
  assert.deepEqual(binaries.map(binaryTarget), [...targets, 'darwin-x64'])
  const [pe] = binaries
  pe[80] = 0
  assert.equal(binaryTarget(pe), undefined)
  assert.equal(binaryTarget(Buffer.alloc(64)), undefined)
})

test('project context actions and shortcut chords refer to registered commands', () => {
  const { commands, menus, keybindings } = manifest.contributes
  const registered = new Set(commands.map(c => c.command))
  const actions = menus['view/item/context']
  for (const item of actions) {
    assert.ok(registered.has(item.command))
    assert.match(item.when, /view == salp\.projects && viewItem == project/)
  }
  for (const chord of keybindings) {
    assert.ok(actions.some(item => item.command === chord.command))
    assert.equal(chord.when, 'salp.projectEditor && editorTextFocus')
  }
  for (const platform of ['mac', 'key'])
    assert.equal(new Set(keybindings.map(item => item[platform])).size, keybindings.length)
})

test('publication instructions require the entire matching set', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'salp-release-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'release'))
  const check = () =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'release.mjs')], {
      cwd: dir,
      encoding: 'utf8'
    })
  const binaries = headers()
  for (const [i, target] of targets.entries()) {
    const zip = new JSZip()
    zip.file(
      'extension.vsixmanifest',
      `<Identity Id="${manifest.name}" Publisher="${manifest.publisher}" Version="${manifest.version}" TargetPlatform="${target}"/><Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="${isPreRelease}"/>`
    )
    zip.file('extension/package.json', JSON.stringify(manifest))
    for (const file of [
      manifest.main,
      manifest.icon,
      'LICENSE.txt',
      'out/licenses.md',
      'readme.md',
      'changelog.md',
      ...manifest.contributes.grammars.map(g => g.path),
      'bin/LICENSE',
      'bin/bedrock-README.md',
      'bin/bedrock-LICENSE',
      'bin/bedrock-LICENSE.bridge-core',
      'bin/bedrock-LICENSE-DOCS',
      `bin/salp-bedrock-${cliVersion}.bin`
    ])
      zip.file('extension/' + file.replace(/^\.\//, ''), 'fixture')
    const cli = target.startsWith('win32') ? 'salp.exe' : 'salp'
    zip.file('extension/bin/' + cli, binaries[i], { unixPermissions: 0o755 })
    await writeFile(
      join(dir, 'release', filename(target)),
      await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' })
    )
    if (i === targets.length - 2) {
      const partial = check()
      assert.notEqual(partial.status, 0)
      assert.doesNotMatch(partial.stdout, /publish --/)
    }
  }
  const complete = check()
  assert.equal(complete.status, 0, complete.stderr)
  for (const tool of ['vsce', 'ovsx'])
    assert.ok(
      complete.stdout.includes(
        `${tool} publish ${isPreRelease ? '--pre-release ' : ''}--packagePath`
      )
    )
})
