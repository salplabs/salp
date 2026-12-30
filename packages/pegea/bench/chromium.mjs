import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build, preview } from 'vite-plus'

const BROWSERS = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium'
]

const LONGEST_ANSWER_MS = 60_000

export const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
export const median = values => values.toSorted((a, b) => a - b)[values.length >> 1]

/** One page of a fresh browser, controlled through its debugging protocol. */
export async function openBrowser({ size = '1400,1000', scale = 2 } = {}) {
  const path = BROWSERS.find(candidate => candidate && existsSync(candidate))
  if (!path) throw new Error('No browser found. Set CHROME_PATH.')
  const profile = await mkdtemp(join(tmpdir(), 'salp-bench-'))
  const child = spawn(
    path,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--enable-gpu',
      `--window-size=${size}`,
      `--force-device-scale-factor=${scale}`,
      'about:blank'
    ],
    { stdio: 'ignore' }
  )
  let target
  for (let attempt = 0; !target && attempt < 100; attempt++) {
    await pause(100)
    try {
      const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      target = targets.find(({ type }) => type === 'page')
    } catch {
      // The browser is still starting.
    }
  }
  if (!target) throw new Error('The browser did not start.')
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise(resolve => (socket.onopen = resolve))
  const waiting = new Map()
  let lastId = 0
  /** `onevent` hears what the browser reports on its own, such as recorded frames. */
  const page = { onevent: undefined }
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    const { id, result, error } = message
    if (!id) return page.onevent?.(message)
    if (!waiting.has(id)) return
    const { resolve, reject } = waiting.get(id)
    waiting.delete(id)
    if (error) reject(new Error(error.message))
    else resolve(result)
  }
  socket.onclose = () => {
    for (const { reject } of waiting.values()) reject(new Error('The browser closed.'))
    waiting.clear()
  }
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++lastId
      // A browser that stopped drawing would never answer.
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(new Error(`The browser did not answer: ${method} ${params.expression ?? ''}`))
      }, LONGEST_ANSWER_MS)
      const settle = use => value => {
        clearTimeout(timer)
        use(value)
      }
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject) })
      socket.send(JSON.stringify({ id, method, params }))
    })
  const evaluate = async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description)
    return result.value
  }
  // Not into the downloads folder of whoever runs this. It goes away with the profile.
  const downloads = { behavior: 'allow', downloadPath: join(profile, 'downloads') }
  await send('Browser.setDownloadBehavior', downloads)
  await send('Performance.enable')
  /** Opens a page and waits until `ready`, an expression, holds there. */
  const load = async (url, ready = 'window.bench?.isReady') => {
    await send('Page.navigate', { url })
    while (!(await evaluate(ready).catch(() => false))) await pause(20)
  }
  const metric = async name => {
    const { metrics } = await send('Performance.getMetrics')
    return metrics.find(metric => metric.name === name).value
  }
  const close = async () => {
    await send('Browser.close').catch(() => {})
    child.kill()
    await pause(300)
    await rm(profile, { recursive: true, force: true })
  }
  return Object.assign(page, { send, evaluate, load, metric, close })
}

/** Builds a page, and serves it while `use` runs. */
export async function servePage(root, use) {
  const outDir = await mkdtemp(join(tmpdir(), 'salp-bench-page-'))
  await build({ root, configFile: false, logLevel: 'error', build: { outDir, emptyOutDir: true } })
  const server = await preview({
    root,
    configFile: false,
    logLevel: 'error',
    build: { outDir },
    preview: {
      host: '127.0.0.1',
      port: 0,
      // Such a page may read the clock to 5 µs instead of 100.
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp'
      }
    }
  })
  try {
    await use(server.resolvedUrls.local[0])
  } finally {
    await server.close()
    await rm(outDir, { recursive: true, force: true })
  }
}
