import { writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { median, openBrowser, pause, servePage } from '@salpland/pegea/bench'

/**
 * Measures the graph in a real browser without a window. Times are what the page's main thread works
 * per frame, with layout and painting, relative to some fixed work, as in Pegea's benchmark. Usage:
 *
 *   pnpm bench:browser [--dom] [--rounds=1] [--pictures=folder]
 */
const root = fileURLToPath(new URL('browser', import.meta.url))
const usesGpu = !process.argv.includes('--dom')
const option = name =>
  process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const rounds = Number(option('rounds') ?? 1)
const pictures = option('pictures')
const FIXED_WORK_MS = 0.4
const SIZES = { large: 720, stress: 4800 }

async function measure({ send, evaluate, load, metric }, url) {
  const results = {}
  const workOf = async action => {
    const before = await metric('TaskDuration')
    await action()
    return ((await metric('TaskDuration')) - before) * 1000
  }
  const heap = async () => {
    await send('HeapProfiler.collectGarbage')
    // The graph is in typed arrays, which are not part of the heap.
    const { usedSize, backingStorageSize } = await send('Runtime.getHeapUsage')
    return (usedSize + backingStorageSize) / 1e6
  }
  const perFrame = async (action, frames = 80) => {
    await evaluate(`bench.run('${action}', 15)`)
    return (await workOf(() => evaluate(`bench.run('${action}', ${frames})`))) / frames
  }
  const garbage = async (action, frames = 80) => {
    await evaluate(`bench.run('${action}', 10)`)
    await send('HeapProfiler.startSampling', {
      samplingInterval: 1024,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true
    })
    await evaluate(`bench.run('${action}', ${frames})`)
    const { profile } = await send('HeapProfiler.stopSampling')
    const sum = ({ selfSize, children }) =>
      children.reduce((total, child) => total + sum(child), selfSize)
    return sum(profile.head) / frames / 1024
  }
  const picture = async name => {
    if (!pictures) return
    await pause(400)
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    await writeFile(
      `${pictures}/${usesGpu ? 'gpu' : 'dom'}-${name}.png`,
      Buffer.from(data, 'base64')
    )
  }
  for (const [size, count] of Object.entries(SIZES)) {
    await load(url)
    results[`${size}: prepare`] = await workOf(() => evaluate(`bench.prepare(${usesGpu})`))
    const empty = await heap()
    const open = () =>
      workOf(() => evaluate(`bench.open(${count}, ${usesGpu}).then(bench.nextFrame)`))
    const opened = await open()
    await evaluate('bench.look(1, -760, -40), bench.nextFrame()')
    await pause(300)
    results[`${size}: memory (MB)`] = (await heap()) - empty
    const slowdown = (await perFrame('work')) / FIXED_WORK_MS
    results[`${size}: open, first time`] = opened / slowdown
    results[`${size}: prepare`] /= slowdown
    await evaluate('bench.close(), bench.nextFrame()')
    results[`${size}: memory after closing (MB)`] = (await heap()) - empty
    results[`${size}: open again`] = (await open()) / slowdown
    await evaluate('bench.look(1, -760, -40), bench.nextFrame()')
    await pause(300)
    const time = async (name, action) =>
      (results[`${size}: ${name}`] = (await perFrame(action)) / slowdown)
    await picture(`${size}-near`)
    await time('pan', 'pan')
    await time('zoom', 'zoom')
    await time('hover', 'hover')
    await time('select', 'select')
    await time('connect', 'connect')
    await time('rename', 'rename')
    results[`${size}: garbage per pan (KB)`] = await garbage('pan')
    await evaluate('bench.look(1, -760, -40)')
    await pause(300)
    await evaluate('bench.grab(1)')
    await time('drag one', 'drag')
    results[`${size}: garbage per drag (KB)`] = await garbage('drag')
    await evaluate('bench.drop()')
    await evaluate('bench.grab(500)')
    await time('drag 500', 'drag')
    await evaluate('bench.drop(), bench.look(1, -760, -40)')
    await pause(300)
    await evaluate('bench.pull(), bench.nextFrame()')
    await picture(`${size}-wire`)
    await evaluate('bench.drop(), bench.fit()')
    await pause(400)
    await picture(`${size}-far`)
    await time('pan, all visible', 'pan')
    await time('zoom, all visible', 'zoom')
    results.info = await evaluate('bench.counts()')
    await evaluate('bench.look(1, -760, -40), bench.nextFrame()')
    await pause(300)
    await evaluate('bench.grab(bench.cardCount())')
    await time('drag all', 'drag')
    await evaluate('bench.drop(), bench.overview(), bench.nextFrame()')
    await pause(300)
    await picture(`${size}-overview`)
    await time('overview with minimap', 'overview')
    await evaluate('bench.checkOverview()')
    await evaluate('bench.close()')
  }
  // What a closed graph leaves behind adds up. Sixty nodes fill no list, so any growth is a leak.
  const reopen = async times => {
    for (let time = 0; time < times; time++) {
      await evaluate(`bench.open(60, ${usesGpu}).then(bench.nextFrame)`)
      await evaluate('bench.close(), bench.nextFrame()')
    }
    return heap()
  }
  const before = await reopen(5)
  results['left behind per graph (KB)'] = (((await reopen(20)) - before) * 1000) / 20
  return results
}

const runs = []
await servePage(root, async url => {
  for (let round = 0; round < rounds; round++) {
    const browser = await openBrowser()
    try {
      runs.push(await measure(browser, url))
    } finally {
      await browser.close()
    }
  }
})
const limitsPath = new URL('limits.json', import.meta.url)
const limits = existsSync(limitsPath)
  ? JSON.parse(readFileSync(limitsPath, 'utf8'))[usesGpu ? 'gpu' : 'dom']
  : {}
console.log(`${usesGpu ? 'WebGPU' : 'DOM'}, median of ${rounds} browsers`, runs[0].info)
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
