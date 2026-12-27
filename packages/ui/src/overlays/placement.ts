import { useContext } from 'solid-js'
import { OverlayMountContext } from '../overlay-mount'
import type { OverlayPlacement } from './types'

type Side = 'top' | 'bottom' | 'left' | 'right'
type Align = 'start' | 'center' | 'end'

/** Splits our `side-align` placement into ui-sdk's separate `side` and `align` props. */
export function placementSide(placement: OverlayPlacement): { side: Side; align: Align } {
  const [side, align = 'center'] = placement.split('-') as [Side, Align | undefined]
  return { side, align }
}

/**
 * Where a popup renders. A top-level popup goes to the document body, so its content is never
 * inside a tab or a button, whose children lose their roles. A popup inside another stays in
 * place, within its parent's focus trap and inert boundary.
 */
export function usePopupContainer() {
  const nested = useContext(OverlayMountContext) !== null
  return () => (nested || typeof document === 'undefined' ? undefined : document.body)
}
