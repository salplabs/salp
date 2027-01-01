import type { JSX } from '@solidjs/web'
import { merge, untrack } from 'solid-js'
import { overlayStyles as o } from '../overlays.styles'
import { Button } from '../primitives'
import { hintRef, type HintProps } from './hint'
import { TooltipTriggerProvider } from './tooltip-trigger'
import type { OverlayTrigger } from './types'

export { closeTooltips, hintRef } from './hint'

export type TooltipProps = Omit<HintProps, 'described'> & {
  /** Content of the default button; interactive children belong in the trigger callback instead. */
  children?: JSX.Element
  trigger?: OverlayTrigger
  ariaLabel?: string
  /**
   * What the hint is to assistive technology before it opens: the trigger's name, or a description
   * that says more than its name. Without it, the hint describes the trigger while it is open.
   */
  type?: 'label' | 'description'
}

/** Gives its trigger a hint. The trigger gets a `ref` and, with a `type`, an ARIA attribute. */
export function Tooltip(props: TooltipProps) {
  const type = untrack(() => props.type)
  const ref = hintRef(type ? merge(props, { described: true }) : props)
  // With a computed name, Chrome would never free the first getter and all that it reaches.
  const attributes: JSX.ButtonHTMLAttributes<HTMLButtonElement> =
    type === 'label'
      ? {
          ref,
          get 'aria-label'() {
            return props.content
          }
        }
      : type === 'description'
        ? {
            ref,
            get 'aria-description'() {
              return props.content
            }
          }
        : { ref }
  if (untrack(() => !props.trigger))
    return (
      <Button
        {...attributes}
        variant="ghost"
        size="md"
        class={o.tooltipTrigger}
        aria-label={props.ariaLabel}
        focusableWhenDisabled
      >
        {props.children}
      </Button>
    )
  return (
    <TooltipTriggerProvider value={true}>
      {untrack(() => props.trigger!)(attributes)}
    </TooltipTriggerProvider>
  )
}
