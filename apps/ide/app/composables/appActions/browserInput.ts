import { createSignal, onCleanup, onSettled } from '@solidjs/signals'
import {
  browserCopyTarget,
  browserEditTarget,
  browserPasteTarget,
  type BrowserEditTarget
} from '~/utils/keyboard'

export type BrowserInput = ReturnType<typeof createBrowserInput>

/** Follows which text field has the focus and what the browser can copy, cut and paste there. */
export function createBrowserInput() {
  const [inputTarget, setInputTarget] = createSignal<BrowserEditTarget | null>(
    browserEditTarget(),
    {
      equals: (previous, next) =>
        previous?.element === next?.element &&
        previous?.canCopy === next?.canCopy &&
        previous?.canCut === next?.canCut &&
        previous?.canPaste === next?.canPaste
    }
  )
  const [browserCopyAvailable, setBrowserCopyAvailable] = createSignal(browserCopyTarget() !== null)
  const [browserPasteAvailable, setBrowserPasteAvailable] = createSignal(browserPasteTarget())
  function refreshInputTarget() {
    setInputTarget(browserEditTarget())
    setBrowserCopyAvailable(browserCopyTarget() !== null)
    setBrowserPasteAvailable(browserPasteTarget())
  }
  // One click moves the focus and the selection, and each of them is an event.
  let refresh: ReturnType<typeof setTimeout> | undefined
  function queueInputTarget() {
    refresh ??= setTimeout(() => {
      refresh = undefined
      refreshInputTarget()
    })
  }
  const inputEvents = ['focusin', 'focusout', 'selectionchange', 'input', 'keyup'] as const
  onSettled(() => {
    if (typeof document === 'undefined') return
    refreshInputTarget()
    for (const name of inputEvents) document.addEventListener(name, queueInputTarget)
  })
  onCleanup(() => {
    clearTimeout(refresh)
    if (typeof document !== 'undefined') {
      for (const name of inputEvents) document.removeEventListener(name, queueInputTarget)
    }
  })

  function currentInputTarget() {
    void inputTarget()
    return browserEditTarget()
  }

  return {
    target: inputTarget,
    /** The field as it is at this moment. Callers run again when the focus or selection changes. */
    currentInputTarget,
    browserCopyAvailable,
    browserPasteAvailable
  }
}
