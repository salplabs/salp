import { AnimationEffect } from './animationEffect'

/** Timeline markers are arbitrary strings (or string arrays) in Bedrock. */
export class TimelineEffect extends AnimationEffect<string> {
  protected recent: string[] = []

  tick() {
    this.recent.push(...this.consumeCurrentEffects())
  }

  consumeRecent(): string[] {
    const out = this.recent
    this.recent = []
    return out
  }
}
