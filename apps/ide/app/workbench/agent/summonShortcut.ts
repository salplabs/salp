import { onSettled } from 'solid-js'

/** ⌘I shows the agent, or whatever `toggle` does with it, unless that returns false. */
export function useSummonShortcut(toggle: () => boolean) {
  onSettled(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.key.toLowerCase() !== 'i' ||
        !(event.metaKey || event.ctrlKey) ||
        event.shiftKey ||
        event.altKey ||
        !toggle()
      )
        return
      event.preventDefault()
      event.stopPropagation()
    }
    // On the document, so a pending chord or a shortcut being recorded takes the key first.
    document.addEventListener('keydown', shortcut, true)
    return () => document.removeEventListener('keydown', shortcut, true)
  })
}

/** Stands in for the agent until its code is there, so the first ⌘I already asks for it. */
export function SummonShortcut(props: { enabled: boolean; onSummon(): void }) {
  useSummonShortcut(() => {
    if (!props.enabled) return false
    props.onSummon()
    return true
  })
  return null
}
