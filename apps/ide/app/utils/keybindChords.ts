import { createSignal, runWithOwner } from '@solidjs/signals'
import {
  eventMatchesKeybind,
  eventMatchesStroke,
  markChordEvent,
  type KeybindStroke,
  type KeybindTarget
} from './actions'

/** How long a chord waits for its second stroke, as in VS Code. */
export const CHORD_TIMEOUT_MS = 5000

const MODIFIER_KEY = /^(Meta|OS|Control|Shift|Alt|AltGraph|CapsLock|Fn|FnLock|Hyper|Super)$/

/**
 * Whether `event` begins a chord instead of running a single-stroke shortcut on the same keys.
 * Shortcuts the user chose win over defaults; between equals the single stroke keeps working.
 */
function chordStart(
  event: KeyboardEvent,
  targets: readonly KeybindTarget[]
): KeybindStroke | undefined {
  let start: KeybindStroke | undefined
  let chord = 0
  let single = 0
  for (const { keybinds, customized } of targets) {
    const rank = customized ? 2 : 1
    for (const { second, ...stroke } of keybinds) {
      if (!eventMatchesStroke(event, stroke)) continue
      if (!second) single = Math.max(single, rank)
      else if (rank > chord) {
        chord = rank
        start = stroke
      }
    }
  }
  return chord > single ? start : undefined
}

/**
 * Tracks two-stroke shortcuts for the whole window. The first stroke is held back from the
 * focused surface, and so is whatever follows it: the next key runs its chord or cancels.
 * `targets` lists what `event` could trigger; `first` is the pending stroke, if any.
 */
export function createKeybindChords(
  targets: (event: KeyboardEvent, first: KeybindStroke | null) => readonly KeybindTarget[]
) {
  const [pending, setPending] = createSignal<KeybindStroke | null>(null)
  // Key events can arrive before the signal settles; decisions read this.
  let current: KeybindStroke | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  /** The last key pressed belonged to a chord, so holding it must not reach the surface. */
  let held = false

  const update = (stroke: KeybindStroke | null) => {
    clearTimeout(timer)
    if (stroke) timer = setTimeout(cancel, CHORD_TIMEOUT_MS)
    if (current === stroke) return
    current = stroke
    runWithOwner(null, () => setPending(() => stroke))
  }
  const cancel = () => update(null)
  const consume = (event: KeyboardEvent) => {
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.isComposing) return cancel()
    if (MODIFIER_KEY.test(event.key)) return
    if (event.repeat) return held ? consume(event) : undefined
    const first = current
    const start = first ? undefined : chordStart(event, targets(event, null))
    held = !!(first ?? start)
    if (!first) {
      if (!start) return
      update(start)
      return consume(event)
    }
    cancel()
    markChordEvent(event, first)
    const match = targets(event, first).find(target =>
      target.keybinds.some(bind => eventMatchesKeybind(event, bind))
    )
    if (match && !match.run) return
    consume(event)
    match?.run?.()
  }

  /** Runs ahead of every surface's own key handling, but behind a shortcut being recorded. */
  function listen(): () => void {
    document.addEventListener('keydown', onKeydown, true)
    document.addEventListener('pointerdown', cancel, true)
    document.addEventListener('focusin', cancel, true)
    window.addEventListener('blur', cancel)
    return () => {
      cancel()
      document.removeEventListener('keydown', onKeydown, true)
      document.removeEventListener('pointerdown', cancel, true)
      document.removeEventListener('focusin', cancel, true)
      window.removeEventListener('blur', cancel)
    }
  }

  return { pending, cancel, listen }
}
