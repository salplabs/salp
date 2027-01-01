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
  function batch(time: number) {
    let resolve!: (completed: boolean) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<boolean>((done, fail) => {
      resolve = done
      reject = fail
    })
    return { time, promise, resolve, reject }
  }
  let active: ReturnType<typeof batch> | null = null
  let pending: ReturnType<typeof batch> | null = null

  async function drain() {
    while (pending) {
      active = pending
      pending = null
      try {
        await seek(active.time)
        active.resolve(true)
      } catch (error) {
        active.reject(error)
      }
      active = null
    }
  }

  return {
    request(time) {
      if (pending) {
        pending.time = time
        return pending.promise
      }
      const next = batch(time)
      pending = next
      if (!active) void drain()
      return next.promise
    },
    cancel() {
      // The active seek must finish before the next one can start.
      active?.resolve(false)
      pending?.resolve(false)
      pending = null
    }
  }
}
