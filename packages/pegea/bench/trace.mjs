const CATEGORIES =
  'devtools.timeline,disabled-by-default-devtools.timeline,toplevel,v8,disabled-by-default-v8.gc'

/** What the main thread does, by the names that Chromium gives it. The rest is `other`. */
const PARTS = {
  script: [
    'FunctionCall',
    'EvaluateScript',
    'FireAnimationFrame',
    'EventDispatch',
    'TimerFire',
    'RunMicrotasks',
    'v8.callFunction'
  ],
  style: ['UpdateLayoutTree', 'ParseAuthorStyleSheet'],
  layout: ['Layout'],
  paint: ['PrePaint', 'Paint', 'UpdateLayer'],
  layers: ['Layerize', 'Commit'],
  garbage: ['MinorGC', 'MajorGC', 'V8.GCScavenger', 'V8.GCFinalizeMC', 'V8.GCIncrementalMarking']
}
const partOf = new Map(
  Object.entries(PARTS).flatMap(([part, names]) => names.map(name => [name, part]))
)

export async function traceEvents(browser, step) {
  const events = []
  const complete = new Promise(resolve => {
    browser.onevent = ({ method, params }) => {
      if (method === 'Tracing.dataCollected') events.push(...params.value)
      else if (method === 'Tracing.tracingComplete') resolve()
    }
  })
  await browser.send('Tracing.start', { transferMode: 'ReportEvents', categories: CATEGORIES })
  await step()
  await browser.send('Tracing.end')
  await complete
  browser.onevent = undefined
  return events
}

const at = (sorted, share) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]

/** After such a break in microseconds the browser had time for a frame, whether it drew one or not. */
const BREAK = 4000

/**
 * Main thread time per frame while `step` runs: the usual one, the slow ones, and what the average
 * and the slowest one consist of. In real milliseconds of this computer.
 */
export async function traceWork(browser, step) {
  const events = await traceEvents(browser, step)
  const main = events.find(
    event => event.name === 'thread_name' && event.args.name === 'CrRendererMain'
  )
  const own = events
    .filter(event => event.ph === 'X' && event.pid === main.pid && event.tid === main.tid)
    .sort((left, right) => left.ts - right.ts || right.dur - left.dur)
  const empty = () => Object.fromEntries([...Object.keys(PARTS), 'other'].map(part => [part, 0]))
  const frames = []
  let parts = empty()
  let isDrawn = false
  /** Events that are still running, each inside of the one before. */
  const open = []
  let last = 0
  const close = until => {
    while (open.length && open.at(-1).end <= until) {
      const { part, self, end } = open.pop()
      parts[part] += self / 1000
      last = end
    }
  }
  const finish = () => {
    const work = Object.values(parts).reduce((sum, time) => sum + time, 0)
    // Without anything to draw, these are only small tasks of the browser.
    if (isDrawn || work > 1) frames.push({ work, parts })
    parts = empty()
    isDrawn = false
  }
  for (const event of own) {
    const { ts, dur = 0, name } = event
    close(ts)
    if (!open.length && (isDrawn || ts - last > BREAK)) finish()
    const outer = open.at(-1)
    if (outer) outer.self -= dur
    open.push({ end: ts + dur, self: dur, part: partOf.get(name) ?? outer?.part ?? 'other' })
    if (name === 'Commit') isDrawn = true
  }
  close(Infinity)
  finish()
  const sorted = frames.map(({ work }) => work).sort((a, b) => a - b)
  const mean = empty()
  for (const frame of frames)
    for (const part of Object.keys(mean)) mean[part] += frame.parts[part] / frames.length
  return {
    count: frames.length,
    mean: sorted.reduce((sum, work) => sum + work, 0) / (frames.length || 1),
    median: at(sorted, 0.5) ?? 0,
    p95: at(sorted, 0.95) ?? 0,
    max: sorted.at(-1) ?? 0,
    parts: mean,
    worst: frames.find(({ work }) => work === sorted.at(-1))?.parts ?? mean
  }
}

/**
 * Prints the milliseconds per step that each function takes, alone and with everything that it
 * calls. Minified code has no names worth reading.
 */
export async function printProfile({ send }, step, steps) {
  await send('Profiler.enable')
  await send('Profiler.setSamplingInterval', { interval: 100 })
  await send('Profiler.start')
  await step()
  const { nodes, samples, timeDeltas } = (await send('Profiler.stop')).profile
  const byId = new Map(nodes.map(node => [node.id, { ...node, own: 0 }]))
  samples.forEach((id, index) => (byId.get(id).own += timeDeltas[index] / 1000 / steps))
  const sums = new Map()
  const visit = (node, around) => {
    const { functionName, url, lineNumber } = node.callFrame
    const name = `${functionName || '(anonymous)'} ${url.split('/').at(-1)}:${lineNumber + 1}`
    const sum = sums.get(name) ?? { own: 0, total: 0 }
    sums.set(name, sum)
    let total = node.own
    const inner = new Set(around).add(name)
    for (const child of node.children ?? []) total += visit(byId.get(child), inner)
    sum.own += node.own
    if (!around.has(name)) sum.total += total
    return total
  }
  visit(byId.get(nodes[0].id), new Set())
  for (const key of ['own', 'total']) {
    console.log(`\nms per step, ${key}`)
    const sorted = [...sums].sort((a, b) => b[1][key] - a[1][key])
    for (const [name, sum] of sorted.slice(0, 40))
      console.log(sum[key].toFixed(2).padStart(8), name)
  }
}
