/**
 * Build the desktop frontend only after the actual native resource notices exist. A release builds
 * those of all systems on one machine with `--targets`, and the others take them from there.
 */
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { cpSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { ROOT, isMain, run } from './commands.mjs'
import { prepareModules } from './prepare-dev.mjs'
import { prepareResources } from './prepare-resources.mjs'
import { prepareNativeNotices } from './native-notices.mjs'

/** The app has native engines and keeps the Bedrock data outside of the frontend. */
const WEB_ONLY = /^(?:salp-bedrock-.*\.bin|salp_wasm_.*\.wasm(?:\.gz)?)$/

export function stageFrontend(source, destination) {
  if (!statSync(join(source, 'index.html'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Frontend index.html is missing')
  }
  const extra = readdirSync(source, { recursive: true }).find(file => WEB_ONLY.test(basename(file)))
  if (extra) throw new Error(`The desktop frontend contains a file of the web app: ${extra}`)
  rmSync(destination, { recursive: true, force: true })
  cpSync(source, destination, { recursive: true })
}

/** Only the license notices differ between the targets, so everything else is built once. */
function buildFrontends(targets, destination) {
  prepareResources()
  prepareModules(run, ['--release'])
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
