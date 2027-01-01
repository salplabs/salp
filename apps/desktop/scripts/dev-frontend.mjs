import { spawn } from 'cross-spawn'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { prepareResources } from './prepare-resources.mjs'

const { values } = parseArgs({ options: { port: { type: 'string', default: '3000' } } })
prepareResources()

// The small WASM modules are prepared by desktop's dev entry before Tauri's readiness wait begins.
const frontend = spawn(
  'pnpm',
  ['exec', 'vp', 'dev', '--host', '127.0.0.1', '--port', values.port],
  {
    cwd: fileURLToPath(new URL('../../ide/', import.meta.url)),
    detached: process.platform !== 'win32',
    env: { ...process.env, SALP_DESKTOP_BUILD: '1' },
    stdio: 'inherit'
  }
)

let stopping = false

function stopFrontend(signal = 'SIGTERM') {
  if (stopping || frontend.pid === undefined) return

  stopping = true

  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(frontend.pid), '/t', '/f'], {
      stdio: 'ignore'
    })
    return
  }

  try {
    // detached: true gives the frontend its own process group, so this also
    // stops Vite and its workers instead of leaving port 3000 occupied.
    process.kill(-frontend.pid, signal)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    stopFrontend(signal)
  })
}

frontend.on('exit', (code, signal) => {
  stopping = true
  process.exit(code ?? (signal ? 1 : 0))
})

frontend.on('error', error => {
  console.error(error.message)
  process.exitCode = 1
})

process.on('exit', () => {
  stopFrontend()
})
