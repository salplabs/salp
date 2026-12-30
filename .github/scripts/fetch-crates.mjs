#!/usr/bin/env node
/** Download the locked crates on Windows, where Cargo cannot check out Oxc by itself. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** The Git settings that a private folder would hide, in the order Cargo looks for them. */
function userSettings({ XDG_CONFIG_HOME, APPDATA, LOCALAPPDATA, HOME, USERPROFILE }) {
  return [
    XDG_CONFIG_HOME,
    APPDATA,
    LOCALAPPDATA,
    HOME && join(HOME, '.config'),
    USERPROFILE && join(USERPROFILE, '.config')
  ]
    .filter(Boolean)
    .map(folder => join(folder, 'git/config'))
    .find(file => existsSync(file))
}

/**
 * Oxc's repository has test files with paths of over 200 characters. In Cargo's home they pass
 * Windows' limit of 260, and Cargo stops with "path too long" unless Git allows long paths.
 * Allow them for this one command, so nobody has to change their Git settings. Every later Cargo
 * command finds the finished checkout.
 */
export function fetchCrates({
  offline = false,
  platform = process.platform,
  env = process.env,
  runner = execFileSync
} = {}) {
  if (platform !== 'win32') return
  const folder = mkdtempSync(join(tmpdir(), 'salp-git-'))
  try {
    const settings = userSettings(env)
    const include = settings
      ? `[include]\n\tpath = ${JSON.stringify(settings.replaceAll('\\', '/'))}\n`
      : ''
    mkdirSync(join(folder, 'git'))
    writeFileSync(join(folder, 'git/config'), `${include}[core]\n\tlongpaths = true\n`)
    runner(
      'cargo',
      ['fetch', '--locked', '--target', 'host-tuple', ...(offline ? ['--offline'] : [])],
      {
        cwd: join(import.meta.dirname, '../..'),
        env: { ...env, XDG_CONFIG_HOME: folder },
        stdio: 'inherit'
      }
    )
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    fetchCrates({ offline: process.argv.includes('--offline') })
  } catch (error) {
    console.error(error.message)
    process.exitCode = error.status ?? 1
  }
}
