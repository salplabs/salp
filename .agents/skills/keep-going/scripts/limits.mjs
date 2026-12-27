// Prints how much of the ChatGPT plan's Codex usage is used and when it resets.
// Asks the Codex CLI, which uses the login in ~/.codex. Costs no usage.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'

const MARGIN_MS = 5 * 60_000
const TIMEOUT_MS = 30_000
const HOUR_MS = 3_600_000

/** The Codex that T3 Code uses comes first, as another one may be too old to know the limits. */
function findCodex() {
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex'
  const managed = join(homedir(), '.t3/tools/codex')
  const active = join(managed, 'active.json')
  const version = existsSync(active) ? JSON.parse(readFileSync(active, 'utf8')).version : undefined
  const fromT3 = version ? [join(managed, version, 'bin', name)] : []
  const onPath = (process.env.PATH ?? '').split(delimiter).map(folder => join(folder, name))
  const app =
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
  return [...fromT3, ...onPath, app].find(path => existsSync(path))
}

function readLimits(codex) {
  const child = spawn(codex, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const send = message => child.stdin.write(`${JSON.stringify(message)}\n`)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Codex did not answer in time.')), TIMEOUT_MS)
    timer.unref()
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.on('exit', () => reject(new Error('Codex stopped without an answer.')))
    createInterface({ input: child.stdout }).on('line', line => {
      try {
        const message = JSON.parse(line)
        if (message.error) throw new Error(message.error.message)
        if (message.id === 1) {
          send({ method: 'initialized' })
          send({ id: 2, method: 'account/rateLimits/read' })
        } else if (message.id === 2) resolve(message.result.rateLimits)
      } catch (error) {
        reject(new Error(`Codex could not read the limits: ${error.message}`))
      }
    })
    const clientInfo = { name: 'keep-going', version: '1' }
    send({ id: 1, method: 'initialize', params: { clientInfo } })
  }).finally(() => child.kill('SIGKILL'))
}

/** One line per limit, shortest first, then how often the backup should try. */
function describe(limits) {
  const windows = [limits.primary, limits.secondary]
    .filter(window => window?.resetsAt)
    .sort((a, b) => a.windowDurationMins - b.windowDurationMins)
  if (windows.length === 0) throw new Error('Codex reported no limits.')
  const lines = windows.map(({ usedPercent, windowDurationMins, resetsAt }) => {
    const reset = new Date(resetsAt * 1000)
    const runAt = new Date(reset.getTime() + MARGIN_MS).toISOString()
    return `${windowDurationMins / 60} hour limit: ${usedPercent}% used, resets ${reset.toString()}, runAt ${runAt}`
  })
  const short = windows[0].windowDurationMins <= 24 * 60
  return [...lines, `backup everyMs: ${(short ? 2 : 6) * HOUR_MS}`]
}

try {
  const codex = findCodex()
  if (!codex) throw new Error('No Codex CLI found.')
  console.log(describe(await readLimits(codex)).join('\n'))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
