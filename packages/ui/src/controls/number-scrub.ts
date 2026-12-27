import { untrack } from 'solid-js'
import { bindDrag } from '@ui-sdk/core'

type NumberScrubOptions = {
  value: number
  step: number
  clamp(value: number): number
  /** Checked on every move; becoming blocked mid-gesture cancels it. */
  blocked(): boolean | undefined
  onStart?(): void
  onChange(value: number): void
  onRestore?(initial: number): void
  /** Runs once a moved gesture ends; cancellation has already restored the initial value. */
  onEnd?(value: number, cancelled: boolean): void
  /** A press released without moving. */
  onPress?(): void
}

/** Shift ×10, Alt ×0.1, like the arrow keys of every number control. */
export const scrubPrecision = (event: { shiftKey: boolean; altKey: boolean }) =>
  event.shiftKey ? 10 : event.altKey ? 0.1 : 1

/**
 * The one horizontal scrub gesture for number controls: a 2px dead zone keeps clicks as clicks, then every 4px is one
 * increment, snapped to it unless Ctrl/Cmd asks for free movement. Escape cancels and restores the initial value.
 * Returns `finish(cancelled, restore)` so a host can end the gesture, for example when it is disposed.
 */
export function startNumberScrub(event: PointerEvent, options: NumberScrubOptions) {
  const element = event.currentTarget as HTMLElement
  const initial = Number.isFinite(options.value) ? options.value : 0
  let origin = event.clientX,
    latest = initial,
    moved = false,
    done = false
  // ui-sdk follows the pointer: capture, document listeners, a move per frame, Escape cancels.
  const stop = bindDrag(element, event, {
    threshold: 2,
    cancelOnEscape: true,
    onStart: start => {
      origin = start.clientX
      moved = true
      untrack(() => options.onStart?.())
    },
    onMove: sample =>
      untrack(() => {
        if (options.blocked()) return finish(true)
        const increment = options.step * scrubPrecision(sample.event)
        const delta = (sample.x - origin) * increment * 0.25
        const value = options.clamp(
          initial +
            (sample.event.ctrlKey || sample.event.metaKey
              ? delta
              : Math.round(delta / increment) * increment)
        )
        if (value === latest) return
        latest = value
        options.onChange(value)
      }),
    onEnd: (_end, canceled) => end(canceled)
  })
  function end(cancelled: boolean, restore = true) {
    if (done) return
    done = true
    untrack(() => {
      if (!moved) {
        if (!cancelled) options.onPress?.()
        return
      }
      if (cancelled && restore) (options.onRestore ?? options.onChange)(initial)
      options.onEnd?.(cancelled ? initial : latest, cancelled)
    })
  }
  function finish(cancelled: boolean, restore = true) {
    stop()
    end(cancelled, restore)
  }
  return finish
}
