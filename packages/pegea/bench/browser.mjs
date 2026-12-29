import { loadavg } from 'node:os'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { median, openBrowser, pause, servePage } from './chromium.mjs'

/**
 * Measures the editor in a real browser, where layout, the graphics card and memory count as well.
 * Fails when something got slower than `limits.json` allows. The speed of the processor changes all
 * the time, so the page also does a little fixed work with everything it measures. That work, the
 * probe, is taken out of the time, which then counts relative to how long the probe took. Usage:
 *
 *   pnpm bench:browser [--dom] [--rounds=5] [--fixture=json|mixed|molang]
 *
 * `CHROME_PATH` picks a browser based on Chromium.
 */
const root = fileURLToPath(new URL('browser', import.meta.url))
const usesGpu = !process.argv.includes('--dom')
const mode = process.argv.find(arg => arg.startsWith('--mode='))?.slice(7) ?? ''
if (!['', 'marks', 'map', 'lens', 'many', 'sticky', 'search', 'git', 'full'].includes(mode))
  throw new Error('Unknown extension mode')
const open = `bench.open(${usesGpu}, ${JSON.stringify(mode)})`
const fixture = process.argv.find(arg => arg.startsWith('--fixture='))?.slice(10) ?? 'json'
if (!['json', 'mixed', 'molang'].includes(fixture)) throw new Error('Unknown fixture')
const rounds = Number(process.argv.find(name => name.startsWith('--rounds='))?.slice(9) ?? 5)
const MEGABYTE = 1 << 20
/** How long a probe takes at full speed on the computer that the limits are for, an M1. */
const PROBE_MS = 0.142
const unitOf = name => (name.startsWith('memory') ? 'MB' : name.startsWith('garbage') ? 'KB' : 'ms')

async function measure({ send, evaluate, load, metric }, url) {
  const heap = async () => {
    await send('HeapProfiler.collectGarbage')
    return (await metric('JSHeapUsedSize')) / 1e6
  }
  const results = {}
  const scaled = {}
  const record = (name, value, atFullSpeed = value) => {
    results[name] = value
    scaled[name] = atFullSpeed
  }
  const KEY = { key: 'x', code: 'KeyX', windowsVirtualKeyCode: 88 }
  /** Does something once per frame. Typing uses real keys, so what the browser does for them counts. */
  const run = async (action, frames, rest = 0) => {
    if (action !== 'type') return evaluate(`bench.run('${action}', ${frames})`)
    const length = await evaluate('bench.length()')
    for (let frame = 0; frame < frames; frame++) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', text: 'x', ...KEY })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...KEY })
      await evaluate('bench.probeFrame()')
      if (rest) await pause(rest)
    }
    if ((await evaluate('bench.length()')) !== length + frames) throw new Error('A key got lost.')
  }
  /** Milliseconds that the page's main thread works for something, with layout and painting. */
  const recordWork = async (name, action, count = 1) => {
    await evaluate('bench.takeProbes()')
    const before = await metric('TaskDuration')
    await action()
    const total = ((await metric('TaskDuration')) - before) * 1000
    const probes = await evaluate('bench.takeProbes()')
    const time = (total - probes.time) / count
    record(name, time, (time * PROBE_MS * probes.count) / probes.time)
  }
  const recordFrames = async (name, action) => {
    const frames = 200
    await run(action, 60)
    await recordWork(name, () => run(action, frames), frames)
  }
  /** Opens the text and shows it. Time spent waiting for the screen does not count. */
  const openAgain = () => evaluate(`${open}.then(bench.nextFrame)`)
  /** The same, with everything that the browser does until the text is on the screen. */
  const openAndPaint = () => evaluate(`${open}.then(bench.nextFrame).then(bench.nextFrame)`)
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
  await load(url, 'window.bench?.isReady')
  await evaluate('bench.warmUp()')
  const empty = await heap()
  await evaluate(`bench.generate(${MEGABYTE}, '${fixture}')`)
  await evaluate('bench.takeProbes()')
  const opened = await evaluate(open)
  const probes = await evaluate('bench.takeProbes()')
  for (const [part, time] of Object.entries(opened))
    record(`open 1 MB, first time: ${part}`, time, (time * PROBE_MS * probes.count) / probes.time)
  await evaluate('bench.forgetText()')
  await pause(1500)
  if (
    ['lens', 'many', 'full'].includes(mode) &&
    (await evaluate('bench.lensRows()')) !== (mode === 'many' ? 10000 : 80)
  )
    throw new Error('Missing CodeLens rows')
  record('memory with 1 MB open', (await heap()) - empty)
  await evaluate('bench.goToMiddle()')
  await recordFrames('type', 'type')
  // As fast as people type. The processor slows down in between, so each key takes longer.
  await recordWork('type, 8 keys a second', () => run('type', 40, 125), 40)
  await recordFrames('scroll by a line', 'scroll')
  const slowest = await evaluate(`bench.slowest('scroll', 300)`)
  for (const [name, value] of Object.entries(slowest.raw)) record(`scroll frame, ${name}`, value)
  record('scroll by a line, slowest frames', slowest.time, slowest.probes * PROBE_MS)
  await recordFrames('jump 3 pages', 'jump')
  record('garbage per typed character', await perFrameGarbage('type'))
  record('garbage per scrolled line', await perFrameGarbage('scroll'))
  await evaluate(`bench.close(), bench.generate(${MEGABYTE}, '${fixture}')`)
  await recordWork('open 1 MB, next time', openAgain)
  await evaluate('bench.close()')
  await recordWork('open and paint 1 MB, next time', openAndPaint)
  await evaluate(`bench.close(), bench.generate(${20 * MEGABYTE}, '${fixture}')`)
  await recordWork('open 20 MB, next time', openAgain)
  await pause(1500)
  await evaluate('bench.goToMiddle()')
  await recordFrames('type in 20 MB', 'type')
  await recordFrames('jump 3 pages in 20 MB', 'jump')
  await evaluate('bench.close(), bench.forgetText()')
  await pause(500)
  record('memory after closing 20 MB', (await heap()) - empty)
  return { results, scaled }
}

const runs = []
await servePage(root, async url => {
  for (let round = 0; round < rounds; round++) {
    const browser = await openBrowser()
    try {
      const load = loadavg()[0]
      const sample = await measure(browser, url)
      runs.push(sample)
      if (process.argv.includes('--samples'))
        console.log(JSON.stringify({ load, endLoad: loadavg()[0], ...sample }))
    } finally {
      await browser.close()
    }
  }
})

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
