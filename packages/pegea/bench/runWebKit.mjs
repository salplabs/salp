import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { runBrowser } from './runBrowser.mjs'

/** node runWebKit.mjs <profile> <folder of WebKit>, with the pipes to and from the browser. */
const [profile, webkit] = process.argv.slice(2)
const PIPES = [3, 4]

/**
 * WebKit makes a copy of each file that a page writes, and never deletes it. The folder for them is
 * named after the app, so a copy of the app with another name keeps ours apart from those of other
 * projects. macOS refuses to delete the folder itself, so every run uses the same name.
 */
const NAME = 'dev.salp.bench'
const LONGEST_WRITE_MS = 10 * 60_000

function prepareCommand() {
  const app = join(profile, 'Playwright.app')
  cpSync(join(webkit, 'Playwright.app'), app, { recursive: true, verbatimSymlinks: true })
  const settings = join(app, 'Contents/Info.plist')
  execFileSync('plutil', ['-replace', 'CFBundleIdentifier', '-string', NAME, settings])
  execFileSync('codesign', ['--force', '--sign', '-', '--preserve-metadata=entitlements', app])
  const program = join(app, 'Contents/MacOS/Playwright')
  return [program, '--inspector-pipe', '--headless', `--user-data-dir=${profile}/data`]
}

function deleteCopies() {
  // What is newer than this can belong to a run that starts right now.
  let newest = Date.now()
  const temporary = execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim()
  const folder = join(temporary, `com.apple.WebKit.Networking+${NAME}`)
  if (!existsSync(folder)) return
  let names = readdirSync(folder)
  if (spawnSync('pgrep', ['-qf', 'salp-bench-webkit-']).status === 0) {
    // Another run may still be writing, but not to a copy that old.
    newest -= LONGEST_WRITE_MS
    names = names.filter(name => name.startsWith('FileSystemWritableStream'))
  }
  for (const name of names) {
    const path = join(folder, name)
    if (statSync(path).mtimeMs <= newest) rmSync(path, { recursive: true, force: true })
  }
}

// Settings and caches of the app go to the profile instead of the user's own library.
const env = {
  ...process.env,
  CFFIXED_USER_HOME: profile,
  DYLD_FRAMEWORK_PATH: webkit,
  DYLD_LIBRARY_PATH: webkit
}
await runBrowser(profile, prepareCommand, { env, pipes: PIPES })
deleteCopies()
