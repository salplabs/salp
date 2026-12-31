const PRESSES = new Set(['keydown', 'mousedown', 'wheel'])
/** What makes something happen. A frame between a press and its click only shows the press. */
const ACTIONS = new Set(['keydown', 'click', 'contextmenu', 'wheel'])

/** The outermost tasks: others run inside of them. */
function outermost(tasks) {
  const outer = []
  let end = -Infinity
  for (const task of tasks.toSorted((left, right) => left.start - right.start)) {
    if (task.end <= end) continue
    // The records of WebKit can overlap by a little.
    outer.push([Math.max(task.start, end), task.end])
    end = task.end
  }
  return outer
}

/** How long the main thread works during `step`, in milliseconds. */
export async function traceWork(browser, step) {
  const { tasks } = await browser.trace(step)
  return outermost(tasks).reduce((sum, [start, end]) => sum + end - start, 0)
}

/**
 * How long the main thread works from the input to the first frame that shows it (`first`), for the
 * slowest frame after that and in total (`work`). In WebKit, `wait` is how long another process then
 * takes to draw the first one. A display at 120 Hz leaves 8.3 ms for a frame, a
 * little of it for others.
 */
export async function traceFrames(browser, step) {
  const { tasks, events, frames, waits } = await browser.trace(step)
  const input = events.find(event => PRESSES.has(event.type)) ?? events[0]
  if (!input) return undefined
  const action = events.find(event => ACTIONS.has(event.type)) ?? input
  const outer = outermost(tasks)
  const busyBetween = (from, until) =>
    outer.reduce(
      (sum, [start, end]) => sum + Math.max(0, Math.min(end, until) - Math.max(start, from)),
      0
    )
  let from = input.start
  let first
  let wait
  let slowest = 0
  for (const [index, frame] of frames.entries()) {
    if (frame < action.start) continue
    const busy = busyBetween(from, frame)
    if (first === undefined) {
      first = busy
      wait = waits?.[index]
    } else slowest = Math.max(slowest, busy)
    from = frame
  }
  if (first === undefined) return undefined
  return { first, slowest, wait, work: busyBetween(-Infinity, Infinity) }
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
