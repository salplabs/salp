import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import JSZip from 'jszip'
import { extensionVersion, workspaceVersion } from '../../../.github/scripts/release.mjs'
import manifest from '../package.json' with { type: 'json' }

export const targets = ['win32-x64', 'linux-x64', 'darwin-x64', 'darwin-arm64']
export const host = `${process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime ? 'alpine' : process.platform}-${process.arch}`
/** The version of the CLI inside. It names the data file, and differs for prereleases. */
export const cliVersion = workspaceVersion()
export const isPreRelease = manifest.version !== cliVersion
export const filename = target => `${manifest.name}-${target}-${manifest.version}.vsix`

// Check the actual binary, including on hosts that can run translated code.
export function binaryTarget(bytes) {
  if (bytes.toString('ascii', 0, 2) === 'MZ') {
    const pe = bytes.readUInt32LE(60)
    if (bytes.readUInt32LE(pe) === 0x4550) {
      return { 0x8664: 'win32-x64', 0xaa64: 'win32-arm64' }[bytes.readUInt16LE(pe + 4)]
    }
  }
  if (bytes.readUInt32BE(0) === 0x7f454c46 && bytes[4] === 2 && bytes[5] === 1) {
    return { 62: 'linux-x64', 183: 'linux-arm64' }[bytes.readUInt16LE(18)]
  }
  if (bytes.readUInt32LE(0) === 0xfeedfacf) {
    return { 0x01000007: 'darwin-x64', 0x0100000c: 'darwin-arm64' }[bytes.readUInt32LE(4)]
  }
}

export async function inspect(directory, target) {
  const zip = await JSZip.loadAsync(await readFile(join(directory, filename(target))), {
    checkCRC32: true
  })
  const xml = await zip.file('extension.vsixmanifest').async('string')
  assert.equal(manifest.version, extensionVersion(cliVersion), 'The extension and CLI differ')
  assert.equal(
    xml.includes('Id="Microsoft.VisualStudio.Code.PreRelease" Value="true"'),
    isPreRelease,
    isPreRelease ? 'Expected a prerelease' : 'Expected a stable release'
  )
  const identity = xml.match(/<Identity [^>]+>/)?.[0]
  for (const [key, value] of Object.entries({
    Id: manifest.name,
    Publisher: manifest.publisher,
    Version: manifest.version,
    TargetPlatform: target
  })) {
    assert.ok(identity?.includes(`${key}="${value}"`), `Unexpected ${key} in ${identity}`)
  }
  const pkg = JSON.parse(await zip.file('extension/package.json').async('string'))
  for (const key of ['name', 'publisher', 'version']) assert.equal(pkg[key], manifest[key])
  const binary = target.startsWith('win32-') ? 'salp.exe' : 'salp'
  const native = [
    binary,
    'LICENSE',
    `salp-bedrock-${cliVersion}.bin`,
    'bedrock-README.md',
    'bedrock-LICENSE',
    'bedrock-LICENSE.bridge-core',
    'bedrock-LICENSE-DOCS'
  ]
  assert.deepEqual(
    zip
      .file(/^extension\/bin\//)
      .map(f => f.name.slice('extension/bin/'.length))
      .sort(),
    native.sort()
  )
  for (const name of [
    pkg.main,
    pkg.icon,
    'readme.md',
    'changelog.md',
    'LICENSE.txt',
    'out/licenses.md',
    ...pkg.contributes.grammars.map(g => g.path),
    ...native.map(f => 'bin/' + f)
  ]) {
    const path = 'extension/' + name.replace(/^\.\//, '')
    assert.ok(zip.file(path), `Missing ${path}`)
  }
  const cli = zip.file('extension/bin/' + binary)
  if (binary === 'salp') assert.ok(cli.unixPermissions & 0o111, 'Missing CLI execute permission')
  assert.equal(binaryTarget(await cli.async('nodebuffer')), target.replace('alpine-', 'linux-'))
  return zip
}
