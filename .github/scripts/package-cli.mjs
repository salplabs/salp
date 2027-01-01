#!/usr/bin/env node
/** Build a complete native CLI archive; packaging requires Rust and Node. */
import { parseArgs } from 'node:util'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { create } from 'tar'
import { prepareCliNotices } from '../../apps/desktop/scripts/native-notices.mjs'
import { ROOT, run } from './commands.mjs'
import { main } from './performance.mjs'
import { buildCli } from './cli-size.mjs'
import { fetchCrates } from './fetch-crates.mjs'

export const PLATFORMS = {
  'darwin-arm64': 'darwin-aarch64',
  'linux-x64': 'linux-x86_64',
  'win32-x64': 'windows-x86_64'
}
export async function createArchive(file, stage, names = readdirSync(stage).sort()) {
  await create({ file, cwd: stage, gzip: true, portable: true }, names)
}
await main(import.meta.main, async () => {
  const { values } = parseArgs({
    options: {
      platform: { type: 'string' },
      'out-dir': { type: 'string', default: join(ROOT, 'dist') },
      help: { type: 'boolean' }
    }
  })
  if (values.help)
    return console.log(
      `Usage: node .github/scripts/package-cli.mjs --platform ${Object.values(PLATFORMS).join('|')} [--out-dir dist]`
    )
  if (!Object.values(PLATFORMS).includes(values.platform))
    throw new Error('A supported --platform is required')
  const actual = PLATFORMS[`${process.platform}-${process.arch}`]
  if (actual !== values.platform)
    throw new Error(`native host is ${actual}; refusing to label it ${values.platform}`)
  fetchCrates()
  buildCli()
  const { metadata, license } = prepareCliNotices()
  const binary = process.platform === 'win32' ? 'salp.exe' : 'salp',
    output = resolve(values['out-dir'])
  mkdirSync(output, { recursive: true })
  const archive = join(output, `salp-${values.platform}.tar.gz`),
    stage = mkdtempSync(join(tmpdir(), 'salp-package-'))
  try {
    cpSync(join(metadata.target_directory, 'release', binary), join(stage, binary))
    // `salp server` boots its Linux guest through Virtualization.framework, which
    // requires this entitlement; an explicit identity replaces the ad-hoc one.
    if (process.platform === 'darwin') {
      const identity = process.env.APPLE_SIGNING_IDENTITY || '-'
      run('codesign', [
        '--force',
        '--sign',
        identity,
        '--entitlements',
        join(ROOT, 'crates/bds/virtualization.entitlements'),
        join(stage, binary)
      ])
    }
    writeFileSync(join(stage, 'LICENSE'), license)
    // The data is the same on every platform, so a release compiles it once.
    if (process.env.SALP_PREBUILT_PARTS) {
      const data = join(ROOT, 'target/bedrock-data')
      for (const name of readdirSync(data).filter(name =>
        /^(?:salp-bedrock-.*\.bin|bedrock-.*)$/.test(name)
      ))
        cpSync(join(data, name), join(stage, name))
    } else run('cargo', ['bedrock-data', '--out-dir', stage, '--no-stamp'])
    const env = { ...process.env }
    delete env.SALP_BEDROCK_DATA
    run(join(stage, binary), ['check-data'], { cwd: stage, env })
    await createArchive(archive, stage)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  console.log(archive)
})
