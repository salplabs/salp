import { clock, setClock } from './clock'

interface Batch {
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
  let first = 1,
    start = 1,
    live = 0,
    ticket: number | undefined
  const commands: GPUCommandBuffer[] = []
  const owners: object[] = []
  let queue: GPUQueue | undefined

  function flush(owner?: object) {
    if (!queue || (owner && !owners.includes(owner))) return
    try {
      queue.submit(commands)
    } finally {
      queue = undefined
      commands.length = owners.length = 0
    }
  }
  const group: Batch = {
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
    start = first
    first += running.length
    batch = group
    try {
      for (let i = 0; i < running.length; i++) {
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
      running.length = 0
      batch = undefined
      flush()
    }
  }

  setClock(
    {
      requestAnimationFrame(draw) {
        ticket ??= requestAnimationFrame(tick)
        live++
        return first + pending.push(draw) - 1
      },
      cancelAnimationFrame(id) {
        if (id < first) {
          if (id >= start && id - start < running.length) running[id - start] = undefined
        } else if (pending[id - first]) {
          pending[id - first] = undefined
          if (!--live) {
            cancelAnimationFrame(ticket!)
            ticket = undefined
            first += pending.length
            pending.length = 0
          }
        }
      }
    },
    flush
  )
}
