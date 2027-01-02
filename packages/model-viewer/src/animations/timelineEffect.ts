import { AnimationEffect } from './animationEffect'

/** Timeline markers are arbitrary strings (or string arrays) in Bedrock. */
export class TimelineEffect extends AnimationEffect<string> {
  tick() {
    const listener = this.animation.getAnimator().onEvent
    if (!listener) return this.skipThrough(this.animation.currentTime)
    let entries
    while ((entries = this.getCurrentEffects())) {
      for (const event of entries) listener('timeline', event)
    }
  }
}
