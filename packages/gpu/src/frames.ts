import { clock, setClock } from './clock'

interface Batch {
  late(cost: number): boolean
  /** Keep replayed resources live until the current batch has submitted. */
  retain(owner: object): void
  add(queue: GPUQueue, command: GPUCommandBuffer, owner: object): void
  /** Finish an earlier draw before changing its resources or reading its output. */
  flush(owner?: object): void
}
export let batch: Batch | undefined

/** One display callback per window. Only independent display passes may join the batch.
 * Copies, uploads, captures and synchronous draws outside a tick remain immediate. */
export function shareFrames() {
  if (clock !== globalThis) return
  type Slot = FrameRequestCallback | undefined
  let pending: Slot[] = [],
    running: Slot[] = []
  let lanes: number[] = [],
    spareLanes: number[] = []
  // Keep the high-water capacity. Truncating to zero can discard an
  // array's backing store even when the next frame is identical.
  let count = 0,
    runningCount = 0
  let first = 1,
    start = 1,
    live = 0,
    ticket: number | undefined
  const commands: GPUCommandBuffer[] = []
  const owners: object[] = []
  let queue: GPUQueue | undefined

  // Budget against the 120 Hz target. Leave two milliseconds for the browser.
  // Never wait on the GPU. Sample a fence only while previews compete for time.
  let deadline = 0,
    sample = false,
    busy: GPUQueue | undefined
  function flush(owner?: object) {
    if (!queue || (owner && !owners.includes(owner))) return
    try {
      queue.submit(commands)
      if (sample && !busy) {
        sample = false
        const submitted = (busy = queue)
        const done = () => {
          if (busy === submitted) busy = undefined
        }
        void submitted.onSubmittedWorkDone().then(done, done)
      }
    } finally {
      queue = undefined
      while (commands.length) commands.pop()
      while (owners.length) owners.pop()
    }
  }
  const group: Batch = {
    retain(owner) {
      owners.push(owner)
    },
    late(cost) {
      sample = true
      return !!busy || performance.now() + cost > deadline
    },
    add(next, command, owner) {
      if (queue !== next) flush()
      queue = next
      commands.push(command)
      owners.push(owner)
    },
    flush
  }

  function tick(now: number) {
    ticket = undefined
    live = 0
    const spare = running
    running = pending
    pending = spare
    const order = lanes
    lanes = spareLanes
    spareLanes = order
    deadline = now + 1000 / 120 - 2
    sample = false
    start = first
    first += count
    runningCount = count
    count = 0
    batch = group
    try {
      // Stable within a lane. The callback stays in its original slot so that
      // earlier lanes can still cancel a later one by its original handle.
      for (let lane = -1; lane <= 1; lane++)
        for (let i = 0; i < runningCount; i++) {
          if (order[i] !== lane) continue
          const draw = running[i]
          if (!draw) continue
          running[i] = undefined
          try {
            draw(now)
          } catch (error) {
            // A failed viewport must not starve other editors.
            globalThis.reportError(error)
          }
        }
    } finally {
      runningCount = 0
      batch = undefined
      flush()
      while (owners.length) owners.pop()
    }
  }

  setClock(
    {
      requestAnimationFrame(draw, lane = 0) {
        lanes[count] = lane
        ticket ??= requestAnimationFrame(tick)
        live++
        pending[count] = draw
        return first + count++
      },
      cancelAnimationFrame(id) {
        if (id < first) {
          if (id >= start && id - start < runningCount) running[id - start] = undefined
        } else if (id - first < count && pending[id - first]) {
          pending[id - first] = undefined
          if (!--live) {
            cancelAnimationFrame(ticket!)
            ticket = undefined
            first += count
            count = 0
          }
        }
      }
    },
    flush
  )
}

/** Bit i invalidates the work in dependencies[i]. Compile transitive edges
 * once. Draws requested during execution belong to the following frame. */
export function framePlan(
  dependencies: readonly number[],
  draw: (work: number, time: number) => void,
  background = false
) {
  if (dependencies.length > 32) throw RangeError('A frame plan supports 32 work bits')
  const edges = Int32Array.from(dependencies)
  for (let i = 0; i < edges.length; i++) {
    for (let j = 0; j < edges.length; j++) if (edges[j]! & (1 << i)) edges[j]! |= edges[i]!
  }
  let pending = 0,
    handle = 0,
    cost = 0,
    skipped = 0,
    disposed = false
  function request(bits: number) {
    if (!bits || disposed) return
    pending |= bits
    handle ||= clock.requestAnimationFrame(run, background ? 1 : 0)
  }
  function run(now: number) {
    handle = 0
    if (background && batch?.late(cost) && skipped < 3) {
      skipped++
      return request(pending)
    }
    skipped = 0
    let work = pending
    pending = 0
    for (let mask = work; mask; mask &= mask - 1) work |= edges[31 - Math.clz32(mask & -mask)] ?? 0
    const start = background ? performance.now() : 0
    draw(work, now)
    if (background) cost += (performance.now() - start - cost) * 0.25
  }
  function rest() {
    if (handle) clock.cancelAnimationFrame(handle)
    skipped = pending = handle = 0
  }
  return {
    request,
    rest,
    dispose() {
      disposed = true
      rest()
    }
  }
}
