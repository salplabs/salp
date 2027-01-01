#!/usr/bin/env node
/**
 * Package platform-targeted VSIXs from the CLI archives of a release. Any system can do that for
 * all platforms. Without `--archives`, build the CLI of this one first.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const EXTENSION = join(ROOT, 'apps/vscode')

// pnpm is a .cmd launcher on Windows; every argument here is fixed.
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32' && command === 'pnpm',
    ...options
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited ${result.status}`)
}

const { values } = parseArgs({
  options: { archives: { type: 'string' }, help: { type: 'boolean' } }
})
if (values.help) {
  console.log('Usage: pnpm package:platform [--archives DIR] (from apps/vscode)')
  process.exit()
}
run('pnpm', ['install', '--frozen-lockfile', '--filter', 'salp-ide', '--filter', 'salp-vscode'])
const { cliVersion, filename, host, inspect, isPreRelease, targets } =
  await import('./artifact.mjs')
const { productChangelog } = await import('../../../.github/scripts/changelog.mjs')
const { extensionVersion } = await import('../../../.github/scripts/release.mjs')
const { PLATFORMS } = await import('../../../.github/scripts/package-cli.mjs')
const { extractArchive } = await import('../../../.github/scripts/smoke-cli.mjs')

const { version } = JSON.parse(readFileSync(join(EXTENSION, 'package.json'), 'utf8'))
if (extensionVersion(cliVersion) !== version)
  throw new Error(`CLI ${cliVersion} must match extension ${version}`)
const changelog = productChangelog('VS Code', cliVersion, {
  file: join(EXTENSION, 'CHANGELOG.md'),
  label: version
})
const ignore = readFileSync(join(EXTENSION, '.vscodeignore'), 'utf8')
const bin = join(EXTENSION, 'bin')

async function packageTarget(target, archives) {
  // Nothing of another version or platform may stay.
  rmSync(bin, { recursive: true, force: true })
  mkdirSync(bin, { recursive: true })
  await extractArchive(join(archives, `salp-${PLATFORMS[target]}.tar.gz`), bin)
  writeFileSync(join(bin, 'CHANGELOG.md'), changelog)
  const files = readdirSync(bin)
  writeFileSync(
    join(bin, '.vscodeignore'),
    // The full changelog in `bin` replaces the one written by hand.
    [ignore, 'CHANGELOG.md', ...files.map(file => `!bin/${file}`), ''].join('\n')
  )
  run(
    'pnpm',
    [
      ...[
        'exec',
        'vsce',
        'package',
        '--no-dependencies',
        ...(isPreRelease ? ['--pre-release'] : [])
      ],
      ...['--changelog-path', 'bin/CHANGELOG.md', '--ignoreFile', 'bin/.vscodeignore'],
      ...['--target', target]
    ],
    { cwd: EXTENSION }
  )
  await inspect(EXTENSION, target)
  console.log(`Packaged and verified ${join(EXTENSION, filename(target))}`)
}

run('pnpm', ['build'], { cwd: EXTENSION })
if (values.archives)
  // pnpm runs this in `apps/vscode`, so the folder is relative to where it was called.
  for (const target of targets)
    await packageTarget(target, resolve(process.env.INIT_CWD ?? '.', values.archives))
else {
  const archives = mkdtempSync(join(tmpdir(), 'salp-cli-'))
  try {
    run(process.execPath, [
      ...['.github/scripts/package-cli.mjs', '--platform', PLATFORMS[host]],
      ...['--out-dir', archives]
    ])
    await packageTarget(host, archives)
  } finally {
    rmSync(archives, { recursive: true, force: true })
  }
}
