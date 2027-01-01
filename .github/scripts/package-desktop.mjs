#!/usr/bin/env node
/** Build signed desktop bundles and stage them under stable release asset names. */
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ROOT, run } from './commands.mjs'
import { PLATFORMS } from './package-cli.mjs'
import { main } from './performance.mjs'

/** Tauri bundle formats per platform; each updater format also yields a `.sig`. */
const DESKTOP_BUNDLES = {
  'darwin-aarch64': [
    { bundle: 'app', dir: 'macos', suffix: '.app.tar.gz', updater: true },
    { bundle: 'dmg', dir: 'dmg', suffix: '.dmg' }
  ],
  'darwin-x86_64': [
    { bundle: 'app', dir: 'macos', suffix: '.app.tar.gz', updater: true },
    { bundle: 'dmg', dir: 'dmg', suffix: '.dmg' }
  ],
  'linux-x86_64': [
    { bundle: 'appimage', dir: 'appimage', suffix: '.AppImage', updater: true },
    { bundle: 'deb', dir: 'deb', suffix: '.deb', updater: true }
  ],
  'windows-x86_64': [{ bundle: 'nsis', dir: 'nsis', suffix: '-setup.exe', updater: true }]
}

/** Pair each produced bundle with its `salp-ide-<platform><suffix>` release name. */
export function desktopAssets(platform, bundleRoot) {
  return DESKTOP_BUNDLES[platform].flatMap(({ dir, suffix, updater }) => {
    const folder = join(bundleRoot, dir)
    const found = existsSync(folder)
      ? readdirSync(folder).filter(name => name.endsWith(suffix))
      : []
    if (found.length !== 1)
      throw new Error(`Expected one ${suffix} bundle in ${folder}, found ${found.length}`)
    const name = `salp-ide-${platform}${suffix}`
    const assets = [{ from: join(folder, found[0]), to: name }]
    if (updater) {
      const signature = join(folder, `${found[0]}.sig`)
      if (!existsSync(signature)) throw new Error(`Missing updater signature ${signature}`)
      assets.push({ from: signature, to: `${name}.sig` })
    }
    return assets
  })
}

main(import.meta.url, async () => {
  const { values } = parseArgs({
    options: {
      platform: { type: 'string' },
      'out-dir': { type: 'string', default: join(ROOT, 'dist') },
      help: { type: 'boolean' }
    }
  })
  if (values.help)
    return console.log(
      `Usage: node .github/scripts/package-desktop.mjs --platform ${Object.keys(DESKTOP_BUNDLES).join('|')} [--out-dir dist]`
    )
  if (!DESKTOP_BUNDLES[values.platform]) throw new Error('A supported --platform is required')
  const actual = PLATFORMS[`${process.platform}-${process.arch}`]
  if (actual !== values.platform)
    throw new Error(`native host is ${actual}; refusing to label it ${values.platform}`)
  if (!process.env.TAURI_SIGNING_PRIVATE_KEY)
    throw new Error('TAURI_SIGNING_PRIVATE_KEY is required to sign updater bundles')
  // Workflows pass a secret that isn't set as an empty value, which Tauri would
  // import as a certificate instead of signing ad hoc.
  for (const [name, value] of Object.entries(process.env))
    if (name.startsWith('APPLE_') && !value) delete process.env[name]
  const bundles = DESKTOP_BUNDLES[values.platform].map(({ bundle }) => bundle).join(',')
  run('pnpm', ['-C', 'apps/desktop', 'exec', 'tauri', 'build', '--ci', '--bundles', bundles])
  const metadata = JSON.parse(
    run('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'], {
      stdio: 'pipe',
      encoding: 'utf8'
    }).stdout
  )
  const output = resolve(values['out-dir'])
  mkdirSync(output, { recursive: true })
  for (const { from, to } of desktopAssets(
    values.platform,
    join(metadata.target_directory, 'release', 'bundle')
  )) {
    copyFileSync(from, join(output, to))
    console.log(join(output, to))
  }
})
