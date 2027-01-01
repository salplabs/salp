import type { ITimestamp } from '../schema/animation'
import type { Animation } from './animation'

/** Decimal frame sums and loop remainders can fall just short of an authored time. */
export function reachedTime(time: number, stamp: number) {
  return time >= stamp || stamp - time <= Math.abs(stamp) * 1e-12
}

export abstract class AnimationEffect<T> {
  abstract tick(): void

  protected currentEffectIndex = 0
  protected effects: (readonly [number, T[]])[]

  constructor(
    protected animation: Animation,
    timestampObj: ITimestamp<T>
  ) {
    const timestamps =
      timestampObj && typeof timestampObj === 'object' && !Array.isArray(timestampObj)
        ? timestampObj
        : {}
    this.effects = Object.entries(timestamps)
      .map(
        ([time, timestampEntry]) =>
          <const>[Number(time), Array.isArray(timestampEntry) ? timestampEntry : [timestampEntry]]
      )
      .filter(([time]) => Number.isFinite(time))
      .sort(([a], [b]) => a - b)
  }

  getCurrentEffects() {
    // We have no effects to play anymore
    if (this.currentEffectIndex >= this.effects.length) return

    const currentEffect = this.effects[this.currentEffectIndex]
    if (!currentEffect) return
    // Time of currentEffect not reached yet, early return
    if (!reachedTime(this.animation.currentTime, currentEffect[0])) return

    this.currentEffectIndex++
    return currentEffect[1]
  }

  /** Consume all timestamps crossed by the current playhead. */
  consumeCurrentEffects(): T[] {
    const effects: T[] = []
    let current = this.getCurrentEffects()
    while (current) {
      effects.push(...current)
      current = this.getCurrentEffects()
    }
    return effects
  }

  /** Consume crossed timestamps while retaining their authored times. */
  consumeCurrentEffectsWithTimes(): Array<{ time: number; effects: T[] }> {
    const consumed: Array<{ time: number; effects: T[] }> = []
    while (this.currentEffectIndex < this.effects.length) {
      const current = this.effects[this.currentEffectIndex]
      if (!current || !reachedTime(this.animation.currentTime, current[0])) break
      this.currentEffectIndex++
      consumed.push({ time: current[0], effects: current[1] })
    }
    return consumed
  }

  /** Move past missed events after the preview was suspended. */
  skipThrough(time: number) {
    while (
      this.currentEffectIndex < this.effects.length &&
      reachedTime(time, this.effects[this.currentEffectIndex]![0])
    )
      this.currentEffectIndex++
  }

  reset() {
    this.currentEffectIndex = 0
  }

  /**
   * Reposition an event cursor for timeline scrubbing. Keep a key exactly at
   * the seek target pending so a subsequent playback tick can emit it.
   */
  seek(time: number) {
    const target = Math.max(0, time)
    const next = this.effects.findIndex(([stamp]) => stamp >= target - 1e-8)
    this.currentEffectIndex = next < 0 ? this.effects.length : next
  }
}
