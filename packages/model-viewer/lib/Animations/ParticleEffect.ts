import type { IParticleEffect } from '../Schema/Animation'
import { AnimationEffect } from './AnimationEffect'
import type { ParticleClock, ParticleRuntime } from '@salpland/particle-renderer/three'

type PendingParticleEntry = {
  entry: IParticleEffect
  effect: string
  eventTime: number
}

export class ParticleEffect extends AnimationEffect<IParticleEffect> {
  protected disposables: Array<{ dispose(): void }> = []
  protected recent: string[] = []
  private pending: PendingParticleEntry[] = []
  private readonly clock: ParticleClock = { id: Symbol('animation-particle-clock') }
  private resyncGeneration = 0
  private registeredRuntime?: ParticleRuntime

  clearActiveEffects() {
    const disposables = this.disposables
    this.disposables = []
    for (const disposable of disposables) disposable.dispose()
  }

  override reset(options?: { preservePending?: boolean }) {
    super.reset()
    this.resyncGeneration++
    this.clearActiveEffects()
    if (!options?.preservePending) this.pending = []
    else if (this.animation.loops) {
      // Events queued before the wrap spawn after the new clock starts at zero.
      for (const item of this.pending) item.eventTime = 0
    }
    this.runtime()?.resetClock(this.clock)
  }

  /** Clear active visuals and move the event cursor without rebuilding effects. */
  override seek(time: number) {
    this.resyncGeneration++
    this.clearActiveEffects()
    this.pending = []
    super.seek(time)
    this.runtime()?.resetClock(this.clock, Math.max(0, time))
  }

  /** Rebuild the visual particle graph at an animation playhead. */
  resync(time: number) {
    const target = Math.max(0, time)
    const generation = ++this.resyncGeneration
    const runtime = this.runtime()
    this.clearActiveEffects()
    this.pending = []
    this.recent = []
    runtime?.resetClock(this.clock, target)

    const next = this.effects.findIndex(([stamp]) => stamp > target + 1e-8)
    this.currentEffectIndex = next < 0 ? this.effects.length : next
    for (const [eventTime, entries] of this.effects) {
      if (eventTime > target + 1e-8) break
      for (const entry of entries) {
        const effect = this.prepareEntry(entry, false)
        if (effect) this.spawnPreparedEntry(entry, effect, eventTime, runtime, generation, target)
      }
    }
  }

  /** Advance this animation's clock after all stacked clip transforms apply. */
  advanceTo(time: number) {
    this.runtime()?.advanceTo(this.clock, Math.max(0, time))
  }

  tick() {
    for (const { time, effects } of super.consumeCurrentEffectsWithTimes()) {
      for (const entry of effects) {
        const effect = this.prepareEntry(entry, true)
        if (effect) this.pending.push({ entry, effect, eventTime: time })
      }
    }
  }

  /** Spawn events after every animation clip has contributed its final pose. */
  flushPending() {
    const pending = this.pending
    this.pending = []
    for (const item of pending) {
      this.spawnPreparedEntry(item.entry, item.effect, item.eventTime)
    }
  }

  private runtime(): ParticleRuntime | undefined {
    const runtime = this.animation.getAnimator().particleRuntimeFor(this.animation)
    if (this.registeredRuntime !== runtime) {
      this.registeredRuntime?.unregisterClock(this.clock)
      this.registeredRuntime = runtime
    }
    if (runtime) runtime.registerClock(this.clock, time => this.resync(time))
    return runtime
  }

  private prepareEntry(entry: IParticleEffect, reportRecent: boolean): string | undefined {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
    const { effect, pre_effect_script } = entry
    if (typeof pre_effect_script === 'string' && pre_effect_script) {
      this.animation.executeMolang(pre_effect_script)
    }
    if (typeof effect !== 'string' || !effect) return undefined
    if (reportRecent) {
      this.recent.push(effect)
      this.animation.getAnimator().emitParticle?.(effect)
    }
    return effect
  }

  private spawnPreparedEntry(
    entry: IParticleEffect,
    effect: string,
    eventTime: number,
    runtime = this.runtime(),
    generation = this.resyncGeneration,
    targetTime?: number
  ) {
    if (!runtime) return
    const { locator, bind_to_actor } = entry

    const animator = this.animation.getAnimator()
    const document = animator.particleEffectFor(this.animation, effect)
    if (!document) return

    const model = animator.getModel()
    const locatorGroup =
      bind_to_actor === false ? undefined : locator ? model.getLocator(locator) : undefined
    const instance = runtime.attachEffect(
      {
        path: document.path,
        attachment:
          bind_to_actor === false
            ? undefined
            : {
                transform: locatorGroup ?? model.getGroup(),
                mode: locatorGroup ? 'locator' : 'actor'
              },
        // A terminal event has no further clip ticks. Let the runtime age it.
        clock:
          this.animation.finished && !this.animation.running && targetTime == null
            ? undefined
            : this.clock,
        clockStart: eventTime,
        autoStart: false
      },
      document
    )
    this.disposables.push({
      dispose: () => runtime.removeEffect(instance)
    })

    if (targetTime == null) {
      void instance.play()
      return
    }

    void instance.play().then(() => {
      if (generation !== this.resyncGeneration) {
        runtime.removeEffect(instance)
        return
      }
    })
    // `play()` initializes the simulation synchronously and only waits for
    // the texture handoff after that. Fast-forward the live instance now so
    // a drag seek has particle state to render in the same frame; waiting for
    // the promise here made the animation pose update before its particles.
    const age = Math.max(0, targetTime - eventTime)
    runtime.advanceEffectTo(instance, age)
    if (instance.finished) runtime.removeEffect(instance)
  }

  consumeRecent(): string[] {
    const out = this.recent
    this.recent = []
    return out
  }

  dispose() {
    this.resyncGeneration++
    this.clearActiveEffects()
    this.pending = []
    this.registeredRuntime?.unregisterClock(this.clock)
    this.registeredRuntime = undefined
    this.recent = []
  }
}
