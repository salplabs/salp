import type { RegionSink } from './studioSource'
import type { RegionUpload } from './voxelRenderer'

type RegionUploadStats = {
  queued: number
  frames: number
  installed: number
  totalWorkMs: number
  maxFrameWorkMs: number
  maxUploadWorkMs: number
}

/** Defer expensive geometry preparation and uploads without delaying removals. */
export function createRegionUploadQueue(
  sink: RegionSink,
  options: {
    budgetMs?: number
    now?: () => number
    requestFrame?: (run: FrameRequestCallback) => number
    cancelFrame?: (id: number) => void
    /**
     * Whether uploads must wait, such as for the block library a region's
     * materials resolve from; call `resume` once it is false.
     */
    held?: () => boolean
  } = {}
): RegionSink & { resume: () => void; dispose: () => void; stats: () => RegionUploadStats } {
  const budget = options.budgetMs ?? 2
  const now = options.now ?? (() => performance.now())
  const requestFrame = options.requestFrame ?? (run => requestAnimationFrame(run))
  const cancelFrame = options.cancelFrame ?? (id => cancelAnimationFrame(id))
  // A removal waits as its fade option; uploads as themselves.
  type Removal = { fade: boolean }
  const pending = new Map<string, RegionUpload | Removal>()
  const isRemoval = (entry: RegionUpload | Removal): entry is Removal => !('key' in entry)
  let pendingSets = 0
  let frame: number | null = null
  let disposed = false
  let frames = 0
  let installed = 0
  let totalWorkMs = 0
  let maxFrameWorkMs = 0
  let maxUploadWorkMs = 0

  const held = options.held ?? (() => false)

  function schedule() {
    if (frame === null && pending.size && !disposed && !held()) frame = requestFrame(flush)
  }

  function cancel() {
    if (frame !== null) cancelFrame(frame)
    frame = null
  }

  function drainLeadingRemovals() {
    while (!disposed && pending.size) {
      const [key, entry] = pending.entries().next().value!
      if (!isRemoval(entry)) break
      pending.delete(key)
      sink.remove(key, { fade: entry.fade })
    }
  }

  function flush() {
    frame = null
    if (disposed || !pending.size || held()) return
    const start = now()
    let elapsed = 0
    let ranSet = false
    frames++
    try {
      // One large region may exceed the budget; never starve it indefinitely.
      // Deferred removals do not consume frame budget and apply immediately
      // once every upload queued ahead of them has installed.
      while (!disposed && pending.size) {
        const [key, entry] = pending.entries().next().value!
        if (isRemoval(entry)) {
          pending.delete(key)
          sink.remove(key, { fade: entry.fade })
          continue
        }
        if (ranSet && elapsed >= budget) break
        pending.delete(key)
        pendingSets--
        const uploadStart = now()
        sink.set(entry)
        installed++
        ranSet = true
        const end = now()
        maxUploadWorkMs = Math.max(maxUploadWorkMs, end - uploadStart)
        elapsed = end - start
      }
      drainLeadingRemovals()
    } finally {
      elapsed = now() - start
      totalWorkMs += elapsed
      maxFrameWorkMs = Math.max(maxFrameWorkMs, elapsed)
      schedule()
    }
  }

  return {
    set: upload => {
      if (disposed) return
      const existing = pending.get(upload.key)
      if (existing === undefined) {
        pending.set(upload.key, upload)
        pendingSets++
      } else if (isRemoval(existing)) {
        pending.delete(upload.key)
        pending.set(upload.key, upload)
        pendingSets++
      } else {
        pending.set(upload.key, upload)
      }
      schedule()
    },
    remove: (key, options) => {
      if (disposed) return
      const fade = options?.fade === true
      const existing = pending.get(key)
      if (existing !== undefined) {
        if (isRemoval(existing)) return
        pending.delete(key)
        pendingSets--
        sink.remove(key, { fade })
        drainLeadingRemovals()
        if (!pending.size) cancel()
        return
      }
      if (!pendingSets) {
        sink.remove(key, { fade })
        return
      }
      // Uploads are queued ahead of this removal (such as a replacement LOD
      // mesh): wait until they install so the swap never leaves a blank frame.
      pending.set(key, { fade })
      schedule()
    },
    clear: () => {
      if (disposed) return
      pending.clear()
      pendingSets = 0
      cancel()
      sink.clear()
    },
    resume: schedule,
    dispose: () => {
      disposed = true
      pending.clear()
      pendingSets = 0
      cancel()
    },
    stats: () => ({
      queued: pendingSets,
      frames,
      installed,
      totalWorkMs,
      maxFrameWorkMs,
      maxUploadWorkMs
    })
  }
}
