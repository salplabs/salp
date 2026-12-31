import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { median, openBrowser, pause, servePage } from '../../pegea/bench/chromium.mjs'
import { printProfile, traceWork } from '../../pegea/bench/trace.mjs'

/**
 * Measures the form in a real browser without a window, in real milliseconds of the main thread per
 * frame. A display at 120 Hz leaves 8.3. Usage:
 *
 *   pnpm bench:browser [--rounds=1] [--cpu=1,6] [--only=page,line] [--parts] [--profile=search]
 *
 * `--cpu` slows the processor down, as a phone would. `--parts` says what the time goes into.
 */
const root = fileURLToPath(new URL('browser', import.meta.url))
const option = name =>
  process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const rounds = Number(option('rounds') ?? 1)
const speeds = (option('cpu') ?? '1,6').split(',').map(Number)
const only = option('only')?.split(',')
const profiled = option('profile')
const showsParts = process.argv.includes('--parts')
/** About 1 MB with 26,000 rows. */
const GROUPS = 480
const comments = process.argv.includes('--comments')
const ACTIONS = [
  'line',
  'page',
  'jump',
  'hover',
  'arrow',
  'type',
  'number',
  'open',
  'add',
  'move',
  'edit many',
  'undo',
  'problems',
  'search',
  'find strings',
  'replace strings',
  'all open',
  'switch tab'
]

async function measure(browser, url, cpu) {
  const { send, evaluate, load } = browser
  const results = {}
  const heap = async () => {
    for (let pass = 0; pass < 3; pass++) await send('HeapProfiler.collectGarbage')
    // Rows are in typed arrays, which are not part of the heap.
    const { usedSize, backingStorageSize } = await send('Runtime.getHeapUsage')
    return (usedSize + backingStorageSize) / 1e6
  }
  const garbage = async (action, frames) => {
    await send('HeapProfiler.startSampling', {
      samplingInterval: 512,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true
    })
    await evaluate(`bench.run('${action}', ${frames})`)
    const { profile } = await send('HeapProfiler.stopSampling')
    const sum = ({ selfSize, children }) =>
      children.reduce((total, child) => total + sum(child), selfSize)
    return sum(profile.head) / frames / 1024
  }
  await load(url)
  const empty = await heap()
  await send('Emulation.setCPUThrottlingRate', { rate: cpu })
  const once = async step => {
    const { max, worst } = await traceWork(browser, () =>
      evaluate(`bench.${step}().then(bench.nextFrame)`)
    )
    return { median: max, p95: max, max, garbage: 0, parts: worst }
  }
  const open = groups =>
    evaluate(
      `bench.prepare(${groups}, ${comments}), bench.open().then(bench.learn).then(bench.nextFrame)`
    )
  await evaluate(`bench.prepare(${GROUPS}, ${comments})`)
  results['open, first time'] = await once('open')
  results['schemas, first time'] = await once('schemas')
  await evaluate('bench.close(), bench.nextFrame()')
  results['open again'] = await once('open')
  results['schemas again'] = await once('schemas')
  await evaluate('bench.learn().then(bench.nextFrame)')
  await evaluate('bench.look(900), bench.nextFrame()')
  await pause(300)
  for (const action of ACTIONS) {
    if (only && !only.includes(action)) continue
    if (action === 'number') await evaluate('bench.look(200), bench.nextFrame().then(bench.grab)')
    const frames = cpu > 1 ? 40 : 60
    await evaluate(`bench.run('${action}', 14)`)
    const run = () => evaluate(`bench.run('${action}', ${frames})`)
    if (action === profiled) {
      await printProfile(browser, run, frames)
      continue
    }
    const work = await traceWork(browser, run)
    results[action] = { ...work, garbage: cpu === 1 ? await garbage(action, 20) : 0 }
    if (action === 'number') await evaluate('bench.drop()')
    if (action === 'search') await evaluate('bench.endSearch(), bench.nextFrame()')
    if (action === 'all open') await evaluate('bench.openAll(), bench.nextFrame()')
  }
  await send('Emulation.setCPUThrottlingRate', { rate: 1 })
  const sizes = {}
  if (cpu === 1 && !only) {
    await evaluate('bench.close()')
    await open(GROUPS)
    sizes['memory (MB)'] = (await heap()) - empty
    await evaluate('bench.close(), bench.nextFrame()')
    // What a closed form leaves behind adds up.
    const reopen = async times => {
      for (let time = 0; time < times; time++) {
        await open(30)
        await evaluate('bench.close(), bench.nextFrame()')
      }
      return heap()
    }
    const before = await reopen(5)
    sizes['left behind per form (KB)'] = (((await reopen(20)) - before) * 1000) / 20
  }
  return { results, sizes }
}

const limitsPath = new URL('limits.json', import.meta.url)
const limits = existsSync(limitsPath) ? JSON.parse(readFileSync(limitsPath, 'utf8')) : {}
let failures = 0
const cell = (value, limit, digits = 2) => {
  const isOver = value > limit
  if (isOver) failures++
  return `${value.toFixed(digits).padStart(8)}${isOver ? '!' : ' '}`
}
await servePage(root, async url => {
  for (const cpu of speeds) {
    const runs = []
    for (let round = 0; round < rounds; round++) {
      const browser = await openBrowser()
      try {
        runs.push(await measure(browser, url, cpu))
      } finally {
        await browser.close()
      }
    }
    const limit = limits[`cpu ${cpu}`] ?? {}
    console.log(`\nProcessor ${cpu}x slower, median of ${rounds} browsers, "!" is over the limit`)
    console.log(''.padEnd(20), '  median     p95      max   garbage (KB)')
    for (const name of Object.keys(runs[0].results)) {
      const of = key => median(runs.map(run => run.results[name][key]))
      const parts = Object.keys(runs[0].results[name].parts)
        .map(part => [part, median(runs.map(run => run.results[name].parts[part]))])
        .filter(([, time]) => time >= 0.05)
        .map(([part, time]) => `${part} ${time.toFixed(2)}`)
      console.log(
        name.padEnd(20),
        cell(of('median')),
        cell(of('p95'), limit[name]?.[0]),
        cell(of('max')),
        cell(of('garbage'), limit[name]?.[1], 1),
        showsParts ? parts.join(', ') : ''
      )
    }
    for (const name of Object.keys(runs[0].sizes))
      console.log(name.padEnd(28), cell(median(runs.map(run => run.sizes[name])), limit[name]))
  }
})
process.exit(failures ? 1 : 0)
