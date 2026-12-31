const CATEGORIES = 'devtools.timeline,disabled-by-default-devtools.timeline,toplevel'
const PRESSES = new Set(['keydown', 'mousedown', 'wheel'])
/** What makes something happen. A frame between a press and its click only shows the press. */
const ACTIONS = new Set(['keydown', 'click', 'contextmenu', 'wheel'])

async function traceEvents(browser, step) {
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

/**
 * How long the main thread works from the input to the first frame that shows it, and for the
 * slowest frame after that. A display at 120 Hz leaves 8.3 ms for each, a little of it for others.
 */
export async function traceFrames(browser, step) {
  const events = await traceEvents(browser, step)
  const main = events.find(
    event => event.name === 'thread_name' && event.args.name === 'CrRendererMain'
  )
  const own = events
    .filter(event => event.ph === 'X' && event.pid === main.pid && event.tid === main.tid)
    .sort((left, right) => left.ts - right.ts)
  const inputs = own.filter(event => event.name === 'EventDispatch')
  const input = inputs.find(event => PRESSES.has(event.args.data.type)) ?? inputs[0]
  if (!input) return undefined
  const action = inputs.find(event => ACTIONS.has(event.args.data.type)) ?? input

  // Tasks contain other events: count only the outermost.
  const tasks = []
  let end = 0
  for (const event of own) {
    if (!event.dur || event.ts < end) continue
    end = event.ts + event.dur
    if (end > input.ts) tasks.push([Math.max(event.ts, input.ts), end])
  }
  const response = { first: 0, slowest: 0 }
  let from = input.ts
  let first = true
  for (const event of own) {
    if (event.name !== 'Commit' || event.ts < action.ts) continue
    const until = event.ts + event.dur
    let busy = 0
    for (const [start, stop] of tasks)
      busy += Math.max(0, Math.min(stop, until) - Math.max(start, from))
    if (first) response.first = busy / 1000
    else response.slowest = Math.max(response.slowest, busy / 1000)
    first = false
    from = until
  }
  return first ? undefined : response
}

/** What scripts allocate during `run`, in KiB, whether or not it is still needed afterwards. */
export async function measureAllocations({ send }, run) {
  await send('HeapProfiler.startSampling', {
    samplingInterval: 512,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true
  })
  await run()
  const { profile } = await send('HeapProfiler.stopSampling')
  let bytes = 0
  const nodes = [profile.head]
  for (const node of nodes) {
    bytes += node.selfSize
    nodes.push(...node.children)
  }
  return bytes / 1024
}

/** How many functions run during `step`. Unlike a time, it doesn't depend on what else the computer does. */
export async function countCalls({ send }, step) {
  await send('Profiler.enable')
  await send('Profiler.startPreciseCoverage', { callCount: true, detailed: false })
  await step()
  const { result } = await send('Profiler.takePreciseCoverage')
  await send('Profiler.stopPreciseCoverage')
  await send('Profiler.disable')
  let calls = 0
  for (const { functions } of result) for (const { ranges } of functions) calls += ranges[0].count
  return calls
}

/** What scripts keep in memory, in MiB. */
export async function measureHeap({ send }) {
  for (let pass = 0; pass < 3; pass++) await send('HeapProfiler.collectGarbage')
  return (await send('Runtime.getHeapUsage')).usedSize / 1024 / 1024
}
