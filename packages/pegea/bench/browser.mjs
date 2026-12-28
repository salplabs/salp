import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, preview } from 'vite-plus'

/**
 * Measures the editor in a real browser, where layout, the graphics card and memory count as well.
 * Fails when something got slower than `limits.json` allows. An idle computer runs slower than a busy
 * one, so each browser also does some fixed work, and its times count relative to that. Usage:
 *
 *   pnpm bench:browser [--dom] [--rounds=5]
 *
 * `CHROME_PATH` picks a browser based on Chromium.
 */
const root = fileURLToPath(new URL('browser', import.meta.url))
const usesGpu = !process.argv.includes('--dom')
const rounds = Number(process.argv.find(name => name.startsWith('--rounds='))?.slice(9) ?? 5)
const MEGABYTE = 1 << 20
/** How long the fixed work took on the computer that the limits are for, at full speed. */
const FIXED_WORK_MS = 0.4
const unitOf = name => (name.startsWith('memory') ? 'MB' : name.startsWith('garbage') ? 'KB' : 'ms')
const isTime = name => unitOf(name) === 'ms'

const BROWSERS = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium'
]

const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
const median = values => values.toSorted((a, b) => a - b)[values.length >> 1]

/** One page of a fresh browser, controlled through its debugging protocol. */
async function openBrowser(url) {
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
      '--window-size=1400,1000',
      '--force-device-scale-factor=2',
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
  socket.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data)
    if (!id) return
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
      waiting.set(++lastId, { resolve, reject })
      socket.send(JSON.stringify({ id: lastId, method, params }))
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
  await send('Performance.enable')
  const load = async () => {
    await send('Page.navigate', { url })
    while (!(await evaluate('window.bench?.isReady'))) await pause(20)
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
  return { send, evaluate, load, metric, close }
}

async function measure({ send, evaluate, load, metric }) {
  const heap = async () => {
    await send('HeapProfiler.collectGarbage')
    return (await metric('JSHeapUsedSize')) / 1e6
  }
  const KEY = { key: 'x', code: 'KeyX', windowsVirtualKeyCode: 88 }
  /** Does something once per frame. Typing uses real keys, so what the browser does for them counts. */
  const run = async (action, frames, rest = 0) => {
    if (action !== 'type') return evaluate(`bench.run('${action}', ${frames})`)
    const length = await evaluate('bench.length()')
    for (let frame = 0; frame < frames; frame++) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', text: 'x', ...KEY })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...KEY })
      await evaluate('bench.nextFrame()')
      if (rest) await pause(rest)
    }
    if ((await evaluate('bench.length()')) !== length + frames) throw new Error('A key got lost.')
  }
  /** Milliseconds that the page's main thread works for something, with layout and painting. */
  const workOf = async action => {
    const before = await metric('TaskDuration')
    await action()
    return ((await metric('TaskDuration')) - before) * 1000
  }
  const perFrame = async action => {
    const frames = 200
    await run(action, 60)
    return (await workOf(() => run(action, frames))) / frames
  }
  /** Opens the text and shows it. Time spent waiting for the screen does not count. */
  const openAgain = () => workOf(() => evaluate(`bench.open(${usesGpu}).then(bench.nextFrame)`))
  /** The same, with everything that the browser does until the text is on the screen. */
  const openAndPaint = () =>
    workOf(() => evaluate(`bench.open(${usesGpu}).then(bench.nextFrame).then(bench.nextFrame)`))
  /** Kilobytes that the page allocates per frame, whether they are still needed or not. */
  const perFrameGarbage = async action => {
    const frames = 200
    await run(action, 20)
    await send('HeapProfiler.startSampling', {
      samplingInterval: 1024,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true
    })
    await run(action, frames)
    const { profile } = await send('HeapProfiler.stopSampling')
    const sum = ({ selfSize, children }) =>
      children.reduce((total, child) => total + sum(child), selfSize)
    return sum(profile.head) / frames / 1024
  }
  const results = {}
  await load()
  const empty = await heap()
  await evaluate(`bench.generate(${MEGABYTE})`)
  const opened = await evaluate(`bench.open(${usesGpu})`)
  for (const [part, time] of Object.entries(opened))
    results[`open 1 MB, first time: ${part}`] = time
  await evaluate('bench.forgetText()')
  await pause(1500)
  results['memory with 1 MB open'] = (await heap()) - empty
  await evaluate('bench.goToMiddle()')
  const slowdown = (await perFrame('work')) / FIXED_WORK_MS
  results['type'] = await perFrame('type')
  // As fast as people type. The processor slows down in between, so each key takes longer.
  results['type, 8 keys a second'] = (await workOf(() => run('type', 40, 125))) / 40
  results['scroll by a line'] = await perFrame('scroll')
  results['scroll by a line, slowest frames'] = await evaluate(`bench.slowest('scroll', 300)`)
  results['jump 3 pages'] = await perFrame('jump')
  results['garbage per typed character'] = await perFrameGarbage('type')
  results['garbage per scrolled line'] = await perFrameGarbage('scroll')
  await evaluate(`bench.close(), bench.generate(${MEGABYTE})`)
  results['open 1 MB, next time'] = await openAgain()
  await evaluate('bench.close()')
  results['open and paint 1 MB, next time'] = await openAndPaint()
  await evaluate(`bench.close(), bench.generate(${20 * MEGABYTE})`)
  results['open 20 MB, next time'] = await openAgain()
  await pause(1500)
  await evaluate('bench.goToMiddle()')
  results['type in 20 MB'] = await perFrame('type')
  results['jump 3 pages in 20 MB'] = await perFrame('jump')
  await evaluate('bench.close(), bench.forgetText()')
  await pause(500)
  results['memory after closing 20 MB'] = (await heap()) - empty
  const scaled = Object.fromEntries(
    Object.entries(results).map(([name, value]) => [name, isTime(name) ? value / slowdown : value])
  )
  return { results, scaled }
}

const outDir = await mkdtemp(join(tmpdir(), 'salp-bench-page-'))
await build({ root, configFile: false, logLevel: 'error', build: { outDir, emptyOutDir: true } })
const server = await preview({
  root,
  configFile: false,
  logLevel: 'error',
  build: { outDir },
  preview: { host: '127.0.0.1', port: 0 }
})
const runs = []
try {
  for (let round = 0; round < rounds; round++) {
    const browser = await openBrowser(server.resolvedUrls.local[0])
    try {
      runs.push(await measure(browser))
    } finally {
      await browser.close()
    }
  }
} finally {
  await server.close()
  await rm(outDir, { recursive: true, force: true })
}

const limitsPath = new URL('limits.json', import.meta.url)
const allLimits = existsSync(limitsPath) ? JSON.parse(await readFile(limitsPath, 'utf8')) : {}
const limits = allLimits[usesGpu ? 'gpu' : 'dom'] ?? {}
let failures = 0
console.log(
  `${usesGpu ? 'WebGPU' : 'DOM'}, median of ${rounds} browsers`.padEnd(44),
  'measured   at full speed   limit'
)
for (const name of Object.keys(runs[0].results)) {
  const measured = median(runs.map(({ results }) => results[name]))
  const value = median(runs.map(({ scaled }) => scaled[name]))
  const limit = limits[name]
  const isOver = value > limit
  if (isOver) failures++
  const unit = unitOf(name)
  console.log(
    `${name.padEnd(42)}${measured.toFixed(2).padStart(8)} ${unit}${value.toFixed(2).padStart(12)} ${unit}` +
      `${limit === undefined ? '' : String(limit).padStart(8)}${isOver ? '  TOO MUCH' : ''}`
  )
}
if (failures) process.exitCode = 1
process.exit()
