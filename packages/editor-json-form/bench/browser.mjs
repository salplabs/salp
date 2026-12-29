import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { median, openBrowser, pause, servePage } from '../../pegea/bench/openBrowser.mjs'

/**
 * Measures the form in a real browser without a window. Times are what the page's main thread works
 * per frame, with layout and painting, relative to some fixed work, as in Pegea's benchmark. Usage:
 *
 *   pnpm bench:browser [--rounds=1]
 */
const root = fileURLToPath(new URL('browser', import.meta.url))
const option = name =>
  process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const rounds = Number(option('rounds') ?? 1)
const FIXED_WORK_MS = 0.4
/** Component groups of an entity. The large one has about 800 KB and 30,000 rows. */
const SIZES = { small: 3, large: 480 }

async function measure({ send, evaluate, load, metric }) {
  const results = {}
  const workOf = async action => {
    const before = await metric('TaskDuration')
    await action()
    return ((await metric('TaskDuration')) - before) * 1000
  }
  const heap = async () => {
    await send('HeapProfiler.collectGarbage')
    // Rows are in typed arrays, which are not part of the heap.
    const { usedSize, backingStorageSize } = await send('Runtime.getHeapUsage')
    return (usedSize + backingStorageSize) / 1e6
  }
  const perFrame = async (action, frames = 80) => {
    await evaluate(`bench.run('${action}', 15)`)
    return (await workOf(() => evaluate(`bench.run('${action}', ${frames})`))) / frames
  }
  for (const [size, count] of Object.entries(SIZES)) {
    await load()
    const empty = await heap()
    const opened = await workOf(() => evaluate(`bench.open(${count}, false).then(bench.nextFrame)`))
    const slowdown = (await perFrame('work')) / FIXED_WORK_MS
    results[`${size}: open, first time`] = opened / slowdown
    await evaluate('bench.close(), bench.nextFrame()')
    results[`${size}: open again`] =
      (await workOf(() => evaluate(`bench.open(${count}, true).then(bench.nextFrame)`))) / slowdown
    results[`${size}: memory (MB)`] = (await heap()) - empty
    await evaluate('bench.look(900), bench.nextFrame()')
    await pause(300)
    const time = async action =>
      (results[`${size}: ${action}`] = (await perFrame(action)) / slowdown)
    for (const action of ['line', 'page', 'jump', 'hover', 'arrow', 'type']) await time(action)
    await evaluate('bench.look(200), bench.nextFrame().then(bench.grab)')
    await time('number')
    await evaluate('bench.drop()')
    for (const action of ['open', 'add', 'search']) await time(action)
    await evaluate('bench.endSearch(), bench.nextFrame()')
    results.info = await evaluate('bench.counts()')
    await evaluate('bench.close(), bench.nextFrame()')
    results[`${size}: memory after closing (MB)`] = (await heap()) - empty
  }
  // What a closed form leaves behind adds up.
  const reopen = async times => {
    for (let time = 0; time < times; time++) {
      await evaluate('bench.open(30, true).then(bench.nextFrame)')
      await evaluate('bench.close(), bench.nextFrame()')
    }
    return heap()
  }
  const before = await reopen(5)
  results['left behind per form (KB)'] = (((await reopen(20)) - before) * 1000) / 20
  return results
}

const runs = []
await servePage(root, async url => {
  for (let round = 0; round < rounds; round++) {
    const browser = await openBrowser(url)
    try {
      runs.push(await measure(browser))
    } finally {
      await browser.close()
    }
  }
})
const limitsPath = new URL('limits.json', import.meta.url)
const limits = existsSync(limitsPath) ? JSON.parse(readFileSync(limitsPath, 'utf8')) : {}
console.log(`Median of ${rounds} browsers`, runs[0].info)
let failures = 0
for (const name of Object.keys(runs[0]).filter(name => name !== 'info')) {
  const value = median(runs.map(run => run[name]))
  const isOver = value > limits[name]
  if (isOver) failures++
  console.log(
    `${name.padEnd(36)}${value.toFixed(2).padStart(9)}${String(limits[name] ?? '').padStart(8)}${isOver ? '  TOO MUCH' : ''}`
  )
}
process.exit(failures ? 1 : 0)
