import { createEffect, createSignal, merge, omit, onSettled, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Popover, type PopoverProps } from '../overlays/popover'
import type { OverlayTrigger } from '../overlays/types'
import { overlayStyles } from '../overlays.styles'
import { callEvent } from '../events'
import { MorphSurface, type MorphPhase, type MorphSurfaceProps } from './surface'

export type MorphPopoverProps = Omit<PopoverProps, 'children' | 'variant' | 'initialFocus'> & {
  /** Focused once the morph opens from its trigger. */
  initialFocus?: () => HTMLElement | undefined
} & Pick<
    MorphSurfaceProps,
    | 'collapsed'
    | 'header'
    | 'children'
    | 'companion'
    | 'width'
    | 'collapsedWidth'
    | 'companionWidth'
    | 'companionClass'
    | 'maxHeight'
    | 'origin'
    | 'foldOnClose'
  > & {
    loading?: boolean
    surfaceClass?: MorphSurfaceProps['class']
    onPhaseChange?: (phase: MorphPhase) => void
    onExpanded?: () => void
  }

/** Keep the positioned/focus-owning popover mounted until its surfaces finish folding. */
export function MorphPopover(props: MorphPopoverProps) {
  const [present, setPresent] = createSignal(false)
  let trigger: HTMLElement | undefined
  let disposed = false
  let surface: HTMLElement | undefined
  const renderTrigger: OverlayTrigger = attributes => {
    const connected = merge(attributes, {
      ref: [
        attributes.ref,
        (element: HTMLButtonElement) => {
          trigger = element
        }
      ],
      get 'aria-expanded'() {
        return props.open ? 'true' : 'false'
      },
      onClick: (event => {
        // The positioned root remains open throughout folding. Its toggle must
        // not interpret a new opening gesture as another close request.
        if (!untrack(() => props.open) && untrack(present)) {
          if (!disposed && !untrack(() => props.disabled) && !event.defaultPrevented) {
            const source = event.currentTarget
            props.onOpenChange(true)
            queueMicrotask(() =>
              untrack(() => {
                if (disposed || !props.open || props.loading) return
                const active = document.activeElement
                if (active !== source && active !== document.body) return
                const target = props.initialFocus?.()
                if (target?.isConnected) target.focus({ preventScroll: true })
              })
            )
          }
        } else callEvent(attributes.onClick, event)
      }) as JSX.EventHandler<HTMLButtonElement, MouseEvent>
    })
    return props.renderTrigger ? (
      props.renderTrigger(connected)
    ) : (
      <button
        {...connected}
        type="button"
        class={overlayStyles.popoverTrigger}
        aria-label={props.ariaLabel}
        disabled={props.disabled}
      >
        {props.trigger}
      </button>
    )
  }
  const rest = omit(
    props,
    'open',
    'loading',
    'collapsed',
    'header',
    'children',
    'companion',
    'width',
    'collapsedWidth',
    'companionWidth',
    'companionClass',
    'maxHeight',
    'surfaceClass',
    'origin',
    'foldOnClose',
    'onPhaseChange',
    'onExpanded'
  )
  createEffect(
    () => props.open,
    open => {
      if (open) setPresent(true)
      // A loading popover without a pill can have no surface left to finish folding.
      else if (!surface?.isConnected) setPresent(false)
    }
  )
  onSettled(() => () => {
    disposed = true
  })
  return (
    <Popover
      {...rest}
      renderTrigger={renderTrigger}
      variant="bare"
      open={present()}
      initialFocus={() => untrack(() => (props.loading ? undefined : props.initialFocus?.()))}
    >
      <MorphSurface
        ref={element => {
          surface = element
        }}
        visible={props.open}
        expanded={props.open && !props.loading}
        preset="panel"
        origin={
          props.origin ??
          (() => trigger?.closest<HTMLElement>('[role="tab"], [data-tab-group-header]') ?? trigger)
        }
        width={props.width}
        collapsedWidth={props.collapsedWidth ?? 208}
        foldOnClose={props.foldOnClose}
        header={props.header}
        collapsed={props.collapsed}
        companion={props.companion}
        companionWidth={props.companionWidth}
        maxHeight={props.maxHeight}
        class={props.surfaceClass}
        companionClass={props.companionClass}
        onPhaseChange={props.onPhaseChange}
        onExpanded={props.onExpanded}
        onHidden={() => {
          surface = undefined
          if (!untrack(() => props.open)) setPresent(false)
        }}
      >
        {props.children}
      </MorphSurface>
    </Popover>
  )
}
