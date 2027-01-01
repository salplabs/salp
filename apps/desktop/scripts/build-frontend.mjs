/**
 * Build the desktop frontend only after the actual native resource notices exist. A release builds
 * those of all systems on one machine with `--targets`, and the others take them from there.
 */
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync
} from 'node:fs'
import { join, relative, dirname } from 'node:path'
import { ROOT, isMain, run } from './commands.mjs'
import { prepareResources } from './prepare-resources.mjs'
import { prepareNativeNotices } from './native-notices.mjs'

// Tauri embeds the staged frontend; the Bedrock bundle stays an external resource.
function collectBundles(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectBundles(full, found)
    else if (/^salp-bedrock-.*\.bin$/.test(entry.name)) found.push(full)
  }
  return found
}

export function stageFrontend(source, destination) {
  const bundles = collectBundles(source)
  // Strip every copy of the bundle, but reject stale or incompatible catalogs before staging.
  if (
    !bundles.length ||
    bundles.slice(1).some(file => !readFileSync(file).equals(readFileSync(bundles[0])))
  ) {
    throw new Error(`Expected one distinct frontend Bedrock bundle, found ${bundles.length} files`)
  }
  if (!statSync(join(source, 'index.html'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Frontend index.html is missing')
  }
  rmSync(destination, { recursive: true, force: true })
  function copy(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const from = join(dir, entry.name)
      const to = join(destination, relative(source, from))
      if (entry.isDirectory()) {
        mkdirSync(to, { recursive: true })
        copy(from)
      } else if (
        !/^salp-bedrock-.*\.bin$/.test(entry.name) &&
        !/^salp_wasm_.*\.wasm$/.test(entry.name)
      ) {
        mkdirSync(dirname(to), { recursive: true })
        copyFileSync(from, to)
      }
    }
  }
  mkdirSync(destination, { recursive: true })
  copy(source)
}

/** Only the license notices differ between the targets, so the engines are built once. */
function buildFrontends(targets, destination) {
  prepareResources()
  run('pnpm', ['-C', 'packages/salp-wasm', 'build', '--release'])
  const notices = join(ROOT, 'target/legal/native-notices.json')
  for (const target of targets) {
    prepareNativeNotices({ target, output: notices })
    run('pnpm', ['-C', 'apps/ide', 'exec', 'vp', 'build'], {
      env: { ...process.env, SALP_NATIVE_NOTICES: notices, SALP_DESKTOP_BUILD: '1' }
    })
    run(process.execPath, ['apps/ide/build/checkDesktopEntry.mjs', 'apps/ide/dist'])
    stageFrontend(join(ROOT, 'apps/ide/dist'), destination(target))
  }
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { targets: { type: 'string' } } })
  const prebuilt = target => join(ROOT, 'target/desktop-frontends', target)
  const staged = join(ROOT, 'target/desktop-frontend')
  const host = () =>
    process.env.TAURI_ENV_TARGET_TRIPLE ||
    execFileSync('rustc', ['--print', 'host-tuple'], { encoding: 'utf8' }).trim()
  if (values.targets) buildFrontends(values.targets.split(','), prebuilt)
  else if (process.env.SALP_PREBUILT_PARTS) {
    rmSync(staged, { recursive: true, force: true })
    cpSync(prebuilt(host()), staged, { recursive: true })
  } else buildFrontends([host()], () => staged)
}
