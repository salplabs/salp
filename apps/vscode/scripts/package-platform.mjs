#!/usr/bin/env node
/** Package a platform-targeted VSIX containing the CLI and Bedrock data. */
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fetchCrates } from '../../../.github/scripts/fetch-crates.mjs'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const EXTENSION = join(ROOT, 'apps/vscode')

// pnpm is a .cmd launcher on Windows; every argument here is fixed.
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32' && command !== 'cargo',
    ...options
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited ${result.status}`)
  return result
}

if (process.argv.length > 2) {
  console.log('Usage: pnpm package:platform (from apps/vscode)')
  process.exit(process.argv.includes('--help') ? 0 : 1)
}
run('pnpm', ['install', '--frozen-lockfile', '--filter', 'salp-ide', '--filter', 'salp-vscode'])
const { cliVersion, host: target, isPreRelease } = await import('./artifact.mjs')
if (process.env.SALP_VSIX_TARGET && process.env.SALP_VSIX_TARGET !== target) {
  throw new Error(`Expected ${process.env.SALP_VSIX_TARGET}, got ${target}`)
}
const binary = process.platform === 'win32' ? 'salp.exe' : 'salp'
fetchCrates()
const { productChangelog } = await import('../../../.github/scripts/changelog.mjs')
const { extensionVersion } = await import('../../../.github/scripts/release.mjs')
const { buildCli } = await import('../../../.github/scripts/cli-size.mjs')
buildCli()
const { prepareCliNotices } = await import('../../desktop/scripts/native-notices.mjs')
const { metadata, license } = prepareCliNotices()
const { version } = JSON.parse(readFileSync(join(EXTENSION, 'package.json'), 'utf8'))
const cli = metadata.packages.find(pkg => pkg.name === 'salp_cli')
if (cli?.version !== cliVersion || extensionVersion(cliVersion) !== version)
  throw new Error(`CLI ${cli?.version} must match extension ${version}`)
mkdirSync(join(EXTENSION, 'bin'), { recursive: true })
writeFileSync(join(EXTENSION, 'bin', 'LICENSE'), license)
cpSync(join(metadata.target_directory, 'release', binary), join(EXTENSION, 'bin', binary))
run('cargo', ['bedrock-data', '--out-dir', join(EXTENSION, 'bin'), '--no-stamp'])
writeFileSync(
  join(EXTENSION, 'bin', 'CHANGELOG.md'),
  productChangelog('VS Code', cliVersion, {
    file: join(EXTENSION, 'CHANGELOG.md'),
    label: version
  })
)
// Only include this release's native files, even after packaging another version.
const ignore = readFileSync(join(EXTENSION, '.vscodeignore'), 'utf8')
const files = [
  binary,
  'CHANGELOG.md',
  'LICENSE',
  `salp-bedrock-${cliVersion}.bin`,
  'bedrock-LICENSE',
  'bedrock-LICENSE.bridge-core',
  'bedrock-LICENSE-DOCS',
  'bedrock-README.md'
]
writeFileSync(
  join(EXTENSION, 'bin', '.vscodeignore'),
  // The full changelog in `bin` replaces the one written by hand.
  [ignore, 'CHANGELOG.md', ...files.map(file => `!bin/${file}`), ''].join('\n')
)
for (const [command, args] of [
  ['pnpm', ['test']],
  ['pnpm', ['build']],
  [
    'pnpm',
    [
      'exec',
      'vsce',
      'package',
      '--no-dependencies',
      ...(isPreRelease ? ['--pre-release'] : []),
      '--changelog-path',
      'bin/CHANGELOG.md',
      '--target',
      target,
      '--ignoreFile',
      'bin/.vscodeignore'
    ]
  ],
  ['node', ['scripts/release.mjs', '--host']]
])
  run(command, args, { cwd: EXTENSION })
console.log(`Packaged VSIX under ${EXTENSION} (binary: bin/${binary})`)
