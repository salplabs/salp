/** A pause this long starts a new word when typing to find an item. */
const TYPING_PAUSE = 500

const nameOf = (item: HTMLElement) =>
  (item.getAttribute('aria-label') ?? item.textContent).trim().toLowerCase()

/** Whether a key types text, so a list can look for it. */
export const typesText = (event: KeyboardEvent) =>
  event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing

/** Finds the next item whose name starts with what was typed. Call the result for each letter. */
export function createTypeahead<T>(name: (item: T) => string) {
  let typed = ''
  let typedAt = 0
  return (items: readonly T[], index: number, letter: string): T | undefined => {
    const now = performance.now()
    typed = now - typedAt > TYPING_PAUSE ? letter : typed + letter
    typedAt = now
    // The same letter again goes to the next item that starts with it.
    const text = [...typed].every(other => other === typed[0]) ? typed[0]! : typed
    const from = text.length > 1 ? index : index + 1
    for (let step = 0; step < items.length; step++) {
      const item = items[(Math.max(from, 0) + step) % items.length]!
      if (name(item).startsWith(text)) return item
    }
    return undefined
  }
}

export const createElementTypeahead = () => createTypeahead(nameOf)
