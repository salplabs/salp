#!/usr/bin/env node
/** Run the native app against Solid without changing the supported default entry. */
import { readFile } from 'node:fs/promises'
import { spawn } from 'cross-spawn'
import { fileURLToPath } from 'node:url'
import { prepareDev } from './prepare-dev.mjs'

const desktop = fileURLToPath(new URL('../', import.meta.url))
const source = fileURLToPath(new URL('../src-tauri/', import.meta.url))
const base = JSON.parse(await readFile(`${source}/tauri.conf.json`, 'utf8'))
const platform =
  process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
let overlay = {}
try {
  overlay = JSON.parse(await readFile(`${source}/tauri.${platform}.conf.json`, 'utf8'))
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
const windows = base.app.windows.map((window, index) => ({
  ...window,
  ...overlay.app?.windows?.[index],
  url: 'solid/'
}))
const config = { app: { windows } }
const args = process.argv.slice(2)
const frontendIndex = args.indexOf('--frontend-url')
if (frontendIndex >= 0) {
  const url = args[frontendIndex + 1]
  if (!url || !/^https?:\/\//.test(url))
    throw new Error('--frontend-url requires an HTTP development URL')
  config.build = { devUrl: url, beforeDevCommand: null }
  args.splice(frontendIndex, 2)
} else await prepareDev()
const child = spawn('pnpm', ['exec', 'tauri', 'dev', '--config', JSON.stringify(config), ...args], {
  cwd: desktop,
  stdio: 'inherit'
})
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
child.once('error', error => {
  console.error(error)
  process.exitCode = 1
})
child.once('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0)
})
