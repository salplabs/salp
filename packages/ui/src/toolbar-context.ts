import { createContext, createEffect, onSettled, useContext } from 'solid-js'

export type ToolbarItems = {
  /** The button that Tab reaches. */
  stop: () => Element | undefined
  /** Takes a button that mounted in and returns what takes it out again. */
  join: (element: Element) => () => void
}

/** The `Toolbar` around a button, which then decides about its tab stop. */
export const ToolbarItems = createContext<ToolbarItems | null>(null)

/** Makes a button part of the toolbar around it, if there is one. Call it in the button's body. */
export function joinToolbar(element: HTMLElement) {
  const toolbar = useContext(ToolbarItems)
  if (!toolbar) return
  element.dataset.toolbarItem = ''
  createEffect(
    () => toolbar.stop() === element,
    stop => {
      element.tabIndex = stop ? 0 : -1
    }
  )
  onSettled(() => toolbar.join(element))
}

export function useInToolbar() {
  return useContext(ToolbarItems) !== null
}
