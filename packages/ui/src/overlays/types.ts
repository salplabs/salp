import type { JSX } from '@solidjs/web'

export type OverlayPlacement =
  | 'top'
  | 'top-start'
  | 'top-end'
  | 'bottom'
  | 'bottom-start'
  | 'bottom-end'
  | 'left'
  | 'left-start'
  | 'left-end'
  | 'right'
  | 'right-start'
  | 'right-end'
export type OverlayTrigger = (
  attributes: JSX.ButtonHTMLAttributes<HTMLButtonElement>
) => JSX.Element
