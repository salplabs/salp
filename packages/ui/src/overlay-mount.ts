import { createContext, useContext, type Accessor } from 'solid-js'

/** Nested popups stay inside their owning modal's accessibility and focus boundary. */
export const OverlayMountContext = createContext<Accessor<HTMLElement | undefined> | null>(null)

export function useOverlayMount(): Accessor<HTMLElement | undefined> {
  return useContext(OverlayMountContext) ?? (() => undefined)
}
