import { createSignal } from '@solidjs/signals'
import {
  createAnimationSoundPlayer,
  resolveSoundEffects,
  type AnimationSoundPlayer
} from '../animationSounds'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'

/** The one sound Model Studio plays to let the artist hear an identifier. */
export function createSoundPreview(context: () => ModelPreviewContext | null) {
  const [playing, setPlaying] = createSignal<string | null>(null)
  let player: AnimationSoundPlayer | null = null
  let latest = 0
  function release() {
    player?.dispose()
    player = null
  }
  return {
    /** The sound event `play` plays now, until its last voice ends. */
    playing,
    /**
     * Play a sound event the project or vanilla declares, stopping the one
     * played before. Resolves to why it cannot play, or null once it is
     * starting; `onError` hears of a sample that then fails to play.
     */
    async play(identifier: string, onError?: (message: string) => void): Promise<string | null> {
      const source = context()
      if (!source) return 'No project to read sounds from.'
      const request = ++latest
      release()
      setPlaying(null)
      const { sounds } = await resolveSoundEffects(source, [identifier], [])
      if (request !== latest) return null
      if (!sounds.has(identifier))
        return `No sound file in the project or an installed vanilla pack plays ${identifier}.`
      const next = createAnimationSoundPlayer(sounds, {
        readBytes: source.readBytes,
        onError: message => onError?.(message),
        onIdle: () => {
          if (player === next) setPlaying(null)
        }
      })
      player = next
      setPlaying(identifier)
      next.play(identifier, next)
      return null
    },
    /** Silence the sound `play` started, or is still loading. */
    stop() {
      latest++
      player?.stop()
      setPlaying(null)
    },
    dispose() {
      latest++
      release()
    }
  }
}
