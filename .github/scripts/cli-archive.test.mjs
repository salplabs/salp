import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { temporary } from './temporary.mjs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'vite-plus/test'
import { create } from 'tar'
import AdmZip from 'adm-zip'
import { cliLicense } from '../../apps/desktop/scripts/native-notices.mjs'
import { ROOT } from './commands.mjs'
import { digest, run } from './performance.mjs'
import { createArchive, PLATFORMS } from './package-cli.mjs'
import { extractArchive } from './smoke-cli.mjs'

test('CLI archives retain binary permissions, resource bytes and attribution', async () => {
  const root = temporary('salp-cli-archive-test-'),
    stage = join(root, 'stage'),
    extracted = join(root, 'extracted'),
    archive = join(root, 'cli.tar.gz')
  mkdirSync(stage)
  mkdirSync(extracted)
  for (const name of [
    'salp',
    'salp-bedrock-fixture.bin',
    'LICENSE',
    'bedrock-LICENSE',
    'bedrock-LICENSE.bridge-core',
    'bedrock-LICENSE-DOCS',
    'bedrock-README.md'
  ])
    writeFileSync(join(stage, name), Buffer.from([0, 13, 10, 255]))
  const upstream = join(root, 'fork')
  mkdirSync(join(upstream, 'crates/formatter'), { recursive: true })
  const terms =
    'Permission to use and redistribute this copy of the test dependency with this notice intact.'
  writeFileSync(join(upstream, 'LICENSE'), terms)
  const metadata = {
    packages: [
      {
        id: 'cli',
        name: 'salp_cli',
        version: '1',
        manifest_path: join(ROOT, 'crates/cli/Cargo.toml')
      },
      {
        id: 'fork',
        name: 'oxc_formatter',
        version: '2',
        source: 'git+fixture#abc',
        manifest_path: join(upstream, 'crates/formatter/Cargo.toml')
      },
      {
        id: 'other',
        name: 'unrelated',
        version: '1',
        source: 'registry+fixture',
        manifest_path: join(root, 'missing/Cargo.toml')
      }
    ],
    resolve: { nodes: [{ id: 'cli', deps: [{ pkg: 'fork', dep_kinds: [{ kind: null }] }] }] }
  }
  writeFileSync(join(stage, 'LICENSE'), cliLicense(metadata, { id: 'rust', text: 'Rust terms' }))
  chmodSync(join(stage, 'salp'), 0o755)
  await createArchive(archive, stage)
  await extractArchive(archive, extracted)
  assert.deepEqual(
    readFileSync(join(extracted, 'salp-bedrock-fixture.bin')),
    Buffer.from([0, 13, 10, 255])
  )
  const license = readFileSync(join(extracted, 'LICENSE'), 'utf8')
  for (const file of [
    'LICENSE',
    'crates/typescript/licenses/LICENSE.tsrs',
    'crates/typescript/licenses/NOTICE.tsrs'
  ])
    assert.ok(license.includes(readFileSync(join(ROOT, file), 'utf8')), file)
  assert.ok(license.includes(terms) && license.includes('Rust terms'))
  assert.match(license, /cargo\/oxc_formatter@2\/LICENSE/)
  assert.deepEqual(readFileSync(join(extracted, 'salp')), Buffer.from([0, 13, 10, 255]))
  if (process.platform !== 'win32')
    assert.equal(statSync(join(extracted, 'salp')).mode & 0o777, 0o755)
})
const platform = PLATFORMS[`${process.platform}-${process.arch}`]
/** A release with an installer that runs in a home folder of its own. */
async function installerFixture() {
  const root = temporary('salp-cli-archive-test-')
  const stage = join(root, 'stage')
  const asset = `salp-${platform}.tar.gz`
  mkdirSync(stage)
  for (const name of [
    'salp-bedrock-fixture.bin',
    'LICENSE',
    'bedrock-LICENSE',
    'bedrock-LICENSE.bridge-core',
    'bedrock-LICENSE-DOCS',
    'bedrock-README.md'
  ])
    writeFileSync(join(stage, name), 'fixture')
  writeFileSync(join(stage, 'salp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  await createArchive(join(root, asset), stage)
  writeFileSync(join(root, 'SHA256SUMS'), `${digest(join(root, asset))}  ${asset}\n`)
  const install = (dir, env = {}) =>
    run('sh', [join(ROOT, 'scripts/install.sh')], {
      cwd: root,
      check: false,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        SHELL: '/bin/zsh',
        SALP_INSTALL_DIR: dir,
        SALP_RELEASE_BASE_URL: pathToFileURL(root).href,
        ...env
      }
    })
  return { root, install }
}
const installerTest = test.skipIf(!platform || process.platform === 'win32')
installerTest('installer refuses directories in place of its executable', async () => {
  const { root, install } = await installerFixture()
  const clean = join(root, 'clean')
  const success = await install(clean)
  assert.equal(success.status, 0, success.stderr)
  assert.ok(statSync(join(clean, 'bin/salp')).isFile())
  for (const name of ['salp', 'salp.next']) {
    const dir = join(root, name)
    const existing = join(dir, 'bin', name)
    mkdirSync(existing, { recursive: true })
    const result = await install(dir)
    assert.notEqual(result.status, 0, result.stdout)
    assert.equal(existsSync(join(dir, 'INSTALLER_MANAGED')), false)
    assert.ok(statSync(existing).isDirectory())
    assert.equal(existsSync(join(existing, 'salp.next')), false)
  }
})
installerTest('installer takes the newest prerelease until there is a stable release', async () => {
  const { root, install } = await installerFixture()
  const tools = join(root, 'tools')
  mkdirSync(tools)
  writeFileSync(join(root, 'latest.json'), '{\n  "version": "1.2.0-beta.3"\n}\n')
  // Stands in for GitHub: $LATEST is where `releases/latest` leads, and only $TAG has files.
  writeFileSync(
    join(tools, 'curl'),
    `#!/bin/sh
releases=https://github.com/salplabs/salp/releases
for argument; do
  case "$argument" in https:*) url="$argument" ;; esac
  [ "\${previous:-}" != -o ] || output="$argument"
  previous="$argument"
done
case "$url" in
  "$releases/latest") printf %s "$releases$LATEST" ;;
  "$releases/download/channel-beta/latest.json") cat latest.json ;;
  "$releases/download/$TAG/"*) cp "\${url##*/}" "$output" ;;
  *) exit 22 ;;
esac
`,
    { mode: 0o755 }
  )
  const env = { PATH: `${tools}:${process.env.PATH}`, SALP_RELEASE_BASE_URL: '' }
  for (const [LATEST, TAG] of [
    ['', 'v1.2.0-beta.3'],
    ['/tag/v1.1.0', 'v1.1.0']
  ]) {
    const result = await install(join(root, TAG), { ...env, LATEST, TAG })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(join(root, TAG, 'bin/salp')))
  }
})
const mac = process.platform === 'darwin'
installerTest.each([
  ['zsh', '.zshrc', 'export PATH="$HOME/my salp/bin:$PATH"'],
  ['bash', mac ? '.bash_profile' : '.bashrc', 'export PATH="$HOME/my salp/bin:$PATH"'],
  ['fish', '.config/fish/conf.d/salp.fish', 'fish_add_path --global "$HOME/my salp/bin"'],
  ['dash', '.profile', 'export PATH="$HOME/my salp/bin:$PATH"']
])('installer adds Salp to the PATH of new %s terminals once', async (shell, file, line) => {
  const { root, install } = await installerFixture()
  const dir = join(root, 'my salp')
  const profile = join(root, file)
  const read = () => (existsSync(profile) ? readFileSync(profile, 'utf8') : '')
  if (shell === 'zsh') writeFileSync(profile, 'alias ll=ls') // Without a line break at the end.
  const SHELL = `/bin/${shell}`
  const untouched = await install(dir, { SHELL, SALP_NO_MODIFY_PATH: '1' })
  assert.match(untouched.stdout, /^Add .+ to PATH/m)
  const before = read()
  assert.equal(before.includes('Salp'), false)
  for (let run = 0; run < 2; run++) {
    const result = await install(dir, { SHELL })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.includes(profile), result.stdout)
    assert.equal(read(), `${before}\n# Salp\n${line}\n`)
  }
  if (shell !== 'zsh') return
  const found = await run('sh', ['-c', '. "$HOME/.zshrc"; command -v salp'], {
    cwd: root,
    env: { PATH: '/usr/bin:/bin', HOME: root }
  })
  assert.equal(found.stdout.trim(), join(dir, 'bin/salp'))
})
installerTest(
  'installer leaves the profile alone when PATH is set or cannot be updated',
  async () => {
    const { root, install } = await installerFixture()
    const dir = join(root, 'my salp')
    const profile = join(root, '.zshrc')
    const written = 'alias ll=ls\n# Salp\nexport PATH="$HOME/my salp/bin:$PATH"\n'
    writeFileSync(profile, written)
    const present = await install(dir, { PATH: `${join(dir, 'bin')}:${process.env.PATH}` })
    assert.match(present.stdout, /^Run: salp --help/m)
    // Salp is installed all the same if the file can't be written, or the folder's name needs escaping.
    const blocked = await install(dir, { ZDOTDIR: join(root, 'SHA256SUMS') })
    assert.equal(blocked.status, 0, blocked.stderr)
    assert.match(blocked.stdout, /^Add .+ to PATH/m)
    const odd = await install(join(root, 'a$b'))
    assert.match(odd.stdout, /^Add .+ to PATH/m)
    assert.equal(readFileSync(profile, 'utf8'), written)
  }
)
test('untrusted CLI archive paths cannot escape extraction', async () => {
  const root = temporary('salp-cli-archive-test-'),
    stage = join(root, 'stage'),
    extracted = join(root, 'extracted'),
    archive = join(root, 'unsafe.tar.gz')
  mkdirSync(stage)
  mkdirSync(extracted)
  writeFileSync(join(stage, 'payload'), 'untrusted')
  await create(
    { file: archive, cwd: stage, gzip: true, prefix: '../escape', preservePaths: true },
    ['payload']
  )
  await assert.rejects(
    extractArchive(archive, extracted),
    /Unsafe CLI archive member|path contains/
  )
  assert.equal(existsSync(join(root, 'escape/payload')), false)
})
test('ZIP verification rejects corrupted member CRCs', () => {
  const zip = new AdmZip()
  zip.addFile('BP/manifest.json', Buffer.from('{"test":true}'))
  const buffer = zip.toBuffer(),
    directory = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  buffer.writeUInt32LE(0, 14)
  buffer.writeUInt32LE(0, directory + 16)
  const corrupted = new AdmZip(buffer)
  assert.equal(corrupted.test(), false)
})
