import type { ISoundEffect } from '../schema/animation'
import { AnimationEffect } from './animationEffect'

/**
 * Bedrock sound events are surfaced to the host. The model-viewer package does
 * not own a resource-pack audio resolver, so playback is deliberately left to
 * the IDE/runtime rather than pretending that console logging is audio output.
 */
export class SoundEffect extends AnimationEffect<ISoundEffect> {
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
      const animator = this.animation.getAnimator()
      for (const name of names) {
        animator.onEvent?.('sounds', name)
        animator.emitSound?.(name, this.animation)
      }
    }
  }
}
