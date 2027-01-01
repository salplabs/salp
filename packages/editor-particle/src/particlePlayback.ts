import type { ParticleConfig } from '@salplabs/particle-renderer/core'
import { readParticleValue } from './effect/values'

/** The longest a value can be when it is a number or a random range; formulas have no answer. */
function literalTime(value: unknown): number | null {
  const read = readParticleValue(value)?.value
  if (read?.kind === 'fixed') return Math.max(0, read.value)
  return read?.kind === 'random' ? Math.max(0, read.min, read.max) : null
}

function timelineTimes(value: unknown): number[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  return Object.keys(value as Record<string, unknown>)
    .map(key => literalTime(key))
    .filter((time): time is number => time !== null)
}

/** Infer a useful editor/playback range from lifetime and authored event times. */
export function inferParticleDuration(config: ParticleConfig, fallback = 10): number {
  const lifetime = literalTime(config.lifetime) ?? 0
  const activeTime = literalTime(config.activeTime) ?? 0
  const sleepTime = literalTime(config.sleepTime) ?? 0
  const candidates = [
    lifetime,
    // Include the last particles' lifetime after emission stops, and a full
    // active/sleep cycle when the emitter loops.
    activeTime + lifetime,
    activeTime + sleepTime,
    ...timelineTimes(config.emitterTimeline).map(time => time + lifetime),
    ...timelineTimes(config.particleTimeline)
  ].filter(value => value > 0)
  const maximum = candidates.length > 0 ? Math.max(...candidates) : fallback
  return Math.max(1, Math.ceil(maximum * 100) / 100)
}

type ParticleSeekController = {
  /** False means cancellation; callers must skip work dependent on the seek. */
  request(time: number): Promise<boolean>
  cancel(): void
}

/**
 * Serialize seeks while retaining only the newest pending target. This keeps
 * pointer-driven scrubbing responsive and prevents a slow older seek from
 * applying after a newer request.
 */
export function createParticleSeekController(
  seek: (time: number) => Promise<void> | void
): ParticleSeekController {
  let pending: number | null = null
  let draining = false
  let cancelled = false
  let generation = 0
  let waiters: Array<{
    generation: number
    resolve: (completed: boolean) => void
    reject: (error: unknown) => void
  }> = []

  async function drain() {
    if (draining) return
    draining = true
    try {
      while (!cancelled && pending !== null) {
        const target = pending
        const requestGeneration = generation
        pending = null
        let failure: unknown
        let failed = false
        try {
          await seek(target)
        } catch (error) {
          failed = true
          failure = error
        }
        // Settle every request represented by this target, even on failure.
        // A newer pending target can still recover the preview.
        const completed = waiters.filter(waiter => waiter.generation <= requestGeneration)
        waiters = waiters.filter(waiter => waiter.generation > requestGeneration)
        for (const waiter of completed) {
          if (failed) waiter.reject(failure)
          else waiter.resolve(true)
        }
      }
    } finally {
      draining = false
      if (cancelled) {
        for (const waiter of waiters) waiter.resolve(false)
        waiters = []
      }
    }
  }

  return {
    request(time) {
      cancelled = false
      const requestGeneration = ++generation
      pending = time
      const promise = new Promise<boolean>((resolve, reject) =>
        waiters.push({ generation: requestGeneration, resolve, reject })
      )
      void drain()
      return promise
    },
    cancel() {
      cancelled = true
      pending = null
      generation++
      for (const waiter of waiters) waiter.resolve(false)
      waiters = []
    }
  }
}
