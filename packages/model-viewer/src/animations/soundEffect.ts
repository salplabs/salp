import type { ISoundEffect } from '../schema/animation'
import { AnimationEffect } from './animationEffect'

/**
 * Bedrock sound events are surfaced to the host. The model-viewer package does
 * not own a resource-pack audio resolver, so playback is deliberately left to
 * the IDE/runtime rather than pretending that console logging is audio output.
 */
export class SoundEffect extends AnimationEffect<ISoundEffect> {
  protected recent: string[] = []

  tick() {
    const timestampEntry = super.consumeCurrentEffects()
    if (timestampEntry.length > 0) {
      const names = timestampEntry.flatMap(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
        const script = (entry as ISoundEffect).pre_effect_script
        if (typeof script === 'string' && script) this.animation.executeMolang(script)
        const name = (entry as ISoundEffect).effect
        return typeof name === 'string' && name ? [name] : []
      })
      // Several effect timestamps can be crossed between host polls. Keep all
      // events until the host explicitly consumes them.
      this.recent.push(...names)
      for (const name of names) this.animation.getAnimator().emitSound?.(name, this.animation)
    }
  }

  consumeRecent(): string[] {
    const out = this.recent
    this.recent = []
    return out
  }
}
