import { fileURLToPath } from 'node:url'
import { openBrowser, pause, servePage } from '@salplabs/pegea/bench'

/**
 * How long every single frame keeps the main thread busy, from a trace of a browser without a
 * window. `browser.mjs` averages, which hides the one frame that is late. Usage:
 *
 *   node bench/frames.mjs [--dom] [--rounds=3] [--count=4800] [--only=overview] [--opens]
 *     [--unprepared] [--root=folder of another page.ts]
 *
 * A frame is everything between two animation frames: script, style, layout, painting and other
 * tasks. Times are CPU time of the thread, so programs that run at the same time hardly matter.
 */
const option = (name, otherwise) =>
  process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise
const root = option('root', fileURLToPath(new URL('browser', import.meta.url)))
const usesGpu = !process.argv.includes('--dom')
const count = Number(option('count', 4800))
const rounds = Number(option('rounds', 3))
const isPrepared = !process.argv.includes('--unprepared')
const only = new RegExp(option('only', '.'))
const FRAME_MS = 8.33

const NEAR = 'bench.look(1, -760, -40)'
/** What is traced, and what happens before without being traced. */
const STEPS = [
  ['prepare', '', isPrepared ? `bench.prepare?.(${usesGpu})` : ''],
  ['cold open', '', `bench.open(${count}, ${usesGpu}).then(bench.nextFrame)`],
  ['warm open', 'bench.close()', `bench.open(${count}, ${usesGpu}).then(bench.nextFrame)`],
  ['pan', NEAR, "bench.run('pan', 120)"],
  ['zoom', NEAR, "bench.run('zoom', 120)"],
  ['drag one', `${NEAR}, bench.nextFrame().then(() => bench.grab(1))`, "bench.run('drag', 80)"],
  ['drag all', `bench.drop(), bench.grab(bench.cardCount())`, "bench.run('drag', 80)"],
  ['overview entry', `bench.drop(), ${NEAR}`, 'bench.overview(), bench.nextFrame()'],
  ['overview pan', '', "bench.run('pan', 120)"],
  ['overview zoom', '', "bench.run('zoom', 120)"],
  [
    'overview drag',
    'bench.fit(), bench.nextFrame().then(() => bench.grab(1))',
    "bench.run('drag', 80)"
  ],
  ['overview leave', 'bench.drop(), bench.fit()', NEAR]
]

/** CPU time of the main thread per frame, and of the thread that talks to the graphics card. */
function framesOf(events) {
  /** Of the page: the busiest, since the browser may have a process in reserve. */
  let isMain = new Set()
  const isGpu = new Set()
  for (const { name, pid, tid, args } of events) {
    if (name === 'FireAnimationFrame') isMain.add(`${pid}:${tid}`)
    if (name === 'thread_name' && args.name === 'CrGpuMain') isGpu.add(`${pid}:${tid}`)
  }
  if (!isMain.size) {
    const work = new Map()
    const names = new Set(
      events
        .filter(({ name, args }) => name === 'thread_name' && args.name === 'CrRendererMain')
        .map(({ pid, tid }) => `${pid}:${tid}`)
    )
    for (const { ph, pid, tid, tdur = 0 } of events)
      if (ph === 'X' && names.has(`${pid}:${tid}`))
        work.set(`${pid}:${tid}`, (work.get(`${pid}:${tid}`) ?? 0) + tdur)
    isMain = new Set(
      [...work]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 1)
        .map(([thread]) => thread)
    )
  }
  const tasks = []
  let raster = 0
  for (const event of events) {
    if (event.ph !== 'X' || !event.name.endsWith('RunTask')) continue
    const thread = `${event.pid}:${event.tid}`
    if (isGpu.has(thread)) raster += (event.tdur ?? event.dur) / 1000
    if (isMain.has(thread))
      tasks.push({
        start: event.ts,
        end: event.ts + event.dur,
        work: (event.tdur ?? event.dur) / 1000
      })
  }
  tasks.sort((a, b) => a.start - b.start)
  const starts = events
    .filter(({ name, pid, tid }) => name === 'FireAnimationFrame' && isMain.has(`${pid}:${tid}`))
    .map(({ ts }) => ts)
    .sort((a, b) => a - b)
  const frames = [0]
  let at = 0
  let since = tasks[0]?.start ?? 0
  for (const { start, end, work } of tasks) {
    const first = at
    while (at < starts.length && starts[at] < end) at++
    // While nothing is animated, a frame is as long as it is on a screen with 60 Hz.
    if (at > first || start - since > 16_700) {
      frames.push(0)
      since = start
    }
    frames[frames.length - 1] += work
  }
  return { frames: frames.filter(work => work > 0.02), raster }
}

async function measure(page, url) {
  const { send, evaluate, load } = page
  const results = {}
  await load(url)
  await pause(300)
  for (const [name, before, action] of STEPS) {
    if (before) await evaluate(before)
    if (!only.test(name)) {
      // The steps after it still need what it does, but not its frames.
      await evaluate(action.replace(/, \d+\)$/, ', 3)'))
      continue
    }
    await pause(180)
    const events = []
    const ended = new Promise(resolve => {
      page.onevent = ({ method, params }) => {
        if (method === 'Tracing.dataCollected') for (const event of params.value) events.push(event)
        if (method === 'Tracing.tracingComplete') resolve()
      }
    })
    await send('Tracing.start', {
      transferMode: 'ReportEvents',
      traceConfig: {
        includedCategories: ['toplevel', 'devtools.timeline', '__metadata'],
        excludedCategories: ['*']
      }
    })
    await evaluate(action)
    // The camera comes to rest in here, which draws everything sharp again.
    await pause(200)
    await send('Tracing.end')
    await ended
    results[name] = framesOf(events)
  }
  await evaluate('bench.close()')
  return results
}

const at = (sorted, part) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * part) - 1)]
const ascending = values => values.toSorted((a, b) => a - b)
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
console.log(
  `${usesGpu ? 'WebGPU' : 'DOM'}, ${count} cards, ${rounds} browsers, CPU ms of the main thread per frame`
)
console.log(
  `${''.padEnd(16)}  frames  median     p95   worst  worst per browser (median)  over ${FRAME_MS}  GPU process per frame`
)
for (const [name] of STEPS.filter(([name]) => only.test(name))) {
  const all = ascending(runs.flatMap(run => run[name].frames))
  const worst = ascending(runs.map(run => Math.max(...run[name].frames)))
  const raster = runs.reduce((sum, run) => sum + run[name].raster, 0) / all.length
  const cell = (value, width = 8) => value.toFixed(2).padStart(width)
  console.log(
    `${name.padEnd(16)}${String(all.length).padStart(8)}${cell(at(all, 0.5))}${cell(at(all, 0.95))}${cell(all.at(-1))}${cell(at(worst, 0.5), 28)}${String(all.filter(work => work > FRAME_MS).length).padStart(11)}${cell(raster, 23)}`
  )
}
if (process.argv.includes('--opens'))
  for (const run of runs)
    for (const name of [
      'prepare',
      'cold open',
      'warm open',
      'overview entry',
      'overview leave'
    ].filter(name => run[name]))
      console.log(name.padEnd(16), run[name].frames.map(work => work.toFixed(1)).join(' '))
