import { createMemo, createRenderEffect, createSignal, onCleanup, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  createTooltipController,
  Tooltip as TooltipRoot,
  TooltipContent,
  TooltipTrigger
} from '@ui-sdk/solid/tooltip'
import { overlayStyles as o } from '../overlays.styles'
import { Button, Kbd } from '../primitives'
import { placementSide, usePopupContainer } from './placement'
import { TooltipTriggerProvider } from './tooltip-trigger'
import type { OverlayPlacement, OverlayTrigger } from './types'

export type TooltipProps = {
  /** Short title only. Put explanations in visible help or a popover. */
  content: JSX.Element
  /** Content of the default button; interactive children belong in the trigger callback instead. */
  children?: JSX.Element
  trigger?: OverlayTrigger
  ariaLabel?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  disabled?: boolean
  placement?: OverlayPlacement
  delay?: number
  closeDelay?: number
  shortcuts?: readonly string[]
  /**
   * Whether the hint names its trigger or describes it; by default it names only an unnamed trigger.
   * Set `description` when the hint says more than the trigger's name, so it is there before it opens.
   */
  type?: 'label' | 'description'
  class?: string
}

// Open hints, so a surface that covers the page can close them: they render in the top layer,
// above any overlay that is only stacked by z-index.
const openTooltips = new Set<() => void>()

/** Closes every open tooltip, for a surface that opens over their triggers. */
export function closeTooltips() {
  for (const close of [...openTooltips]) close()
}

export function Tooltip(props: TooltipProps) {
  const container = usePopupContainer()
  const controller = createTooltipController()
  const close = () => {
    controller.close()
  }
  onCleanup(() => openTooltips.delete(close))
  // Most hints are never seen, and each mounted one costs elements, observers and style reads.
  // A hint therefore mounts on its first opening and stays, unless it is what names its trigger or
  // an explicit `type` says that assistive technology needs it.
  const [opened, setOpened] = createSignal(false, { ownedWrite: true })
  const [trigger, setTrigger] = createSignal<JSX.AriaAttributes>({}, { ownedWrite: true })
  const mounted = createMemo<boolean>(
    previous =>
      previous ||
      opened() ||
      !!props.open ||
      props.type !== undefined ||
      !!trigger()['aria-labelledby']
  )
  return (
    <TooltipRoot
      controller={controller}
      open={props.open}
      onOpenChange={open => {
        if (open) {
          setOpened(true)
          openTooltips.add(close)
        } else openTooltips.delete(close)
        props.onOpenChange?.(open)
      }}
      disabled={props.disabled}
      type={props.type}
      delay={props.delay ?? 400}
      closeDelay={props.closeDelay ?? 100}
    >
      <TooltipTrigger
        render={attributes => {
          setTrigger(() => attributes as JSX.AriaAttributes)
          return (
            <TooltipTriggerProvider value={true}>
              {props.trigger ? (
                props.trigger(attributes as JSX.ButtonHTMLAttributes<HTMLButtonElement>)
              ) : (
                <Button
                  {...(attributes as JSX.ButtonHTMLAttributes<HTMLButtonElement>)}
                  variant="ghost"
                  size="md"
                  class={o.tooltipTrigger}
                  aria-label={props.ariaLabel}
                >
                  {props.children}
                </Button>
              )}
            </TooltipTriggerProvider>
          )
        }}
      />
      <TooltipHint {...props} container={container()} mounted={mounted()} />
    </TooltipRoot>
  )
}

/**
 * The hint of a trigger. On the page it renders in the document body and leaves nothing beside its
 * trigger: a sibling breaks layouts keyed on :first-child and :last-child, like a ButtonGroup's
 * rounded ends, and one arriving late moves the items of a list, which blurs a focused trigger.
 * Inside a popup it renders in place, within that popup's focus trap and inert boundary.
 */
function TooltipHint(
  props: Pick<TooltipProps, 'content' | 'shortcuts' | 'placement' | 'class'> & {
    container: HTMLElement | undefined
    mounted: boolean
  }
) {
  const position = () => placementSide(props.placement ?? 'bottom')
  const hint = () => (
    <TooltipContent
      container={props.container}
      side={position().side}
      align={position().align}
      sideOffset={6}
      collisionPadding={8}
      // The hint repeats its trigger's name, so agents act on the trigger alone.
      data-agent-hidden=""
      class={`${o.tooltip} ${props.class ?? ''}`}
    >
      <span class={o.tooltipText}>{props.content}</span>
      <Show when={props.shortcuts?.length}>
        <span class={o.tooltipShortcuts} aria-hidden="true">
          <Kbd size="xs" class="salp-menu-kbd" keys={props.shortcuts} />
        </span>
      </Show>
    </TooltipContent>
  )
  if (untrack(() => props.container) === undefined) return hint()
  createRenderEffect(
    createMemo(() => (props.mounted ? hint() : null)),
    () => {}
  )
  return null
}
