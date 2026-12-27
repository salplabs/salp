import { AnimationEffect } from './AnimationEffect'

/** Timeline markers are arbitrary strings (or string arrays) in Bedrock. */
export class TimelineEffect extends AnimationEffect<string> {
  protected recent: string[] = []

  tick() {
    const events = this.consumeCurrentEffects()
    this.recent.push(...events)
    for (const event of events) this.animation.getAnimator().emitTimeline?.(event)
  }

  consumeRecent(): string[] {
    const out = this.recent
    this.recent = []
    return out
  }
}
