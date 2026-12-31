import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  onSettled,
  untrack
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import { bindLayer } from '@ui-sdk/core'
import { MorphSurface, type MorphPhase, type MorphSurfaceProps } from './surface'
import { classes } from '../classes'

/** Folded flush with its bar: no surface until hovered, like the bar's other controls. */
const FLUSH =
  '[&:not([data-expanded])]:border-transparent [&:not([data-expanded])]:bg-transparent [&:not([data-expanded])]:shadow-none [&:not([data-expanded])]:hover:bg-[var(--salp-state-hover)]'

const FOCUSABLE =
  'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"]),[contenteditable="true"]'

/** Spread onto the pill's button: it names, toggles and receives focus back from the panel. */
export type MorphDockTrigger = {
  ref: (element: HTMLElement) => void
  readonly 'aria-expanded': 'true' | 'false'
  readonly 'aria-controls': string | undefined
  onClick: () => void
}

/** Imperative focus for owners whose panel content mounts late, such as a composer. */
export type MorphDockApi = {
  /** Move focus into the open panel unless the person already moved it elsewhere. */
  settleFocus(): void
  /** Move focus into the open panel. */
  focus(): void
}

export type MorphDockProps = Pick<
  MorphSurfaceProps,
  | 'children'
  | 'preset'
  | 'anchor'
  | 'origin'
  | 'width'
  | 'collapsedWidth'
  | 'maxHeight'
  | 'visible'
  | 'onPhaseChange'
> & {
  open: boolean
  onOpenChange(open: boolean): void
  /**
   * The unfolded panel's header. Folded, the dock is only its pill, so the
   * header belongs to the panel and never shows over the pill.
   */
  header?: JSX.Element
  /** The collapsed pill; spread `trigger` onto its button. Return null to hide the pill. */
  pill(trigger: MorphDockTrigger): JSX.Element
  /** Names the unfolded panel as a region; omit when the content is a named dialog itself. */
  label?: string
  /**
   * `popover` folds on Escape and presses outside; `panel` sits beside the page
   * and folds only on Escape from inside it or with focus nowhere.
   */
  dismiss?: 'popover' | 'panel'
  /** Focus the panel's main control; defaults to its first focusable element. */
  focusPanel?: () => void
  /**
   * How the folded pill sits: `flush` with the bar it is docked in (no surface
   * until hovered; the default), or `floating` on its own surface.
   */
  folded?: 'flush' | 'floating'
  /**
   * Hold the panel folded while its content is not ready, e.g. connecting.
   * Meanwhile the pill reports itself folded, and clicking it or Escape on it
   * cancels the open.
   */
  ready?: boolean
  class?: JSX.ClassValue
  surfaceClass?: MorphSurfaceProps['class']
  ref?: (element: HTMLDivElement) => void
  api?: (api: MorphDockApi) => void
  onExpanded?: () => void
  onCollapsed?: () => void
  /** Data attributes for the dock root, e.g. test or styling hooks. */
  [data: `data-${string}`]: string | boolean | undefined
}

/** Only the `data-*` keys: reading every prop would also evaluate `children`. */
function dataAttributes(props: object): Record<string, unknown> {
  const attributes: Record<string, unknown> = {}
  for (const key of Object.keys(props))
    if (key.startsWith('data-')) attributes[key] = (props as Record<string, unknown>)[key]
  return attributes
}

/**
 * A pill docked in a bar that unfolds into a panel in place, like the agent
 * and background task pills. It owns the disclosure semantics: focus moves
 * into the panel when it unfolds and back to where it came from when it folds.
 */
export function MorphDock(props: MorphDockProps) {
  const id = createUniqueId()
  const panelId = `morph-dock-${id}`
  const [rootElement, setRoot] = createSignal<HTMLDivElement>()
  let rootNode: HTMLDivElement | undefined
  const root = () => rootNode
  let panel: HTMLDivElement | undefined
  let trigger: HTMLElement | undefined
  let prior: HTMLElement | null = null
  let returnFocus = false
  let wasOpen = false
  const expanded = () => props.open && props.ready !== false

  const active = () =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  /** Focus is still where opening left it: the pill, the opener, or nowhere. */
  const untouched = () => {
    const element = active()
    return (
      !element ||
      element === document.body ||
      element === prior ||
      element === trigger ||
      element === root() ||
      element === panel
    )
  }
  const focusPanel = () => {
    if (!panel?.isConnected) return
    props.focusPanel?.()
    if (panel.contains(active())) return
    panel.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true })
    // Inert or hidden controls refuse focus; the panel itself always takes it.
    if (!panel.contains(active())) panel.focus({ preventScroll: true })
  }
  const settleFocus = () =>
    untrack(() => {
      if (expanded() && untouched()) focusPanel()
    })
  props.api?.({ settleFocus, focus: () => untrack(() => expanded() && focusPanel()) })

  createEffect(
    () => props.open,
    open => {
      if (open && !wasOpen) {
        const element = active()
        prior = element && element !== document.body ? element : null
        returnFocus = false
      }
      if (!open && wasOpen) {
        const element = active()
        const inside = !!element && !!root()?.contains(element)
        if (inside || !element || element === document.body) {
          // The opener outside the dock takes focus back now; the pill only exists once folded.
          if (prior?.isConnected && !root()?.contains(prior)) prior.focus({ preventScroll: true })
          else {
            returnFocus = true
            if (inside) root()?.focus({ preventScroll: true })
          }
        }
      }
      wasOpen = open
    }
  )

  // Dismissal and the pill's ARIA follow the unfolded panel, not the request to open it.
  // Bound again without a change, it would come above a menu that opened in it since.
  createEffect(
    createMemo(() => (expanded() ? rootElement() : undefined)),
    element =>
      element
        ? bindLayer(element, {
            onDismiss: (reason, event) => {
              const target = event?.target
              const close =
                props.dismiss === 'panel'
                  ? reason === 'escape-key' &&
                    (element.contains(target as Node) ||
                      target === document.body ||
                      target === document.documentElement)
                  : reason === 'escape-key' || reason === 'outside-press'
              if (close) untrack(() => props.onOpenChange(false))
            }
          })
        : undefined
  )
  // Opening but not ready, the pill is what shows: Escape on it cancels the
  // pending open. Presses elsewhere leave it be, as nothing unfolded yet.
  createEffect(
    () => (props.open && !expanded() ? rootElement() : undefined),
    element => {
      if (!element) return
      const cancel = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
        event.preventDefault()
        untrack(() => props.onOpenChange(false))
      }
      element.addEventListener('keydown', cancel)
      return () => element.removeEventListener('keydown', cancel)
    }
  )
  onSettled(() => () => {
    returnFocus = false
  })

  const attributes: MorphDockTrigger = {
    ref: element => {
      trigger = element
      if (returnFocus && untrack(() => !props.open) && untouched()) {
        returnFocus = false
        queueMicrotask(() => element.isConnected && element.focus({ preventScroll: true }))
      }
    },
    get 'aria-expanded'() {
      return expanded() ? 'true' : 'false'
    },
    get 'aria-controls'() {
      return expanded() ? panelId : undefined
    },
    // Folded, the pill opens; unfolded, it focuses the panel; still opening, it cancels.
    onClick: () =>
      untrack(() => {
        if (expanded()) settleFocus()
        else props.onOpenChange(!props.open)
      })
  }

  return (
    <div
      ref={element => {
        rootNode = element
        setRoot(element)
        props.ref?.(element)
      }}
      {...dataAttributes(props)}
      tabindex={-1}
      class={classes('outline-none', props.class)}
      data-morph-dock
      data-morph-folded={props.folded ?? 'flush'}
    >
      <MorphSurface
        expanded={expanded()}
        visible={props.visible}
        preset={props.preset ?? 'summon'}
        anchor={props.anchor ?? 'bottom-start'}
        origin={props.origin ?? props.anchor ?? 'bottom-start'}
        width={props.width}
        collapsedWidth={props.collapsedWidth}
        maxHeight={props.maxHeight}
        class={classes(props.folded !== 'floating' && FLUSH, props.surfaceClass)}
        onPhaseChange={(phase: MorphPhase) => props.onPhaseChange?.(phase)}
        onExpanded={() => {
          settleFocus()
          props.onExpanded?.()
        }}
        onCollapsed={() => {
          if (returnFocus && trigger?.isConnected && untouched()) {
            returnFocus = false
            trigger.focus({ preventScroll: true })
          }
          props.onCollapsed?.()
        }}
        collapsed={props.pill(attributes)}
      >
        {props.header}
        <div
          ref={element => {
            panel = element
          }}
          id={panelId}
          role={props.label ? 'region' : undefined}
          aria-label={props.label}
          tabindex={-1}
          class="flex min-h-0 flex-1 flex-col outline-none"
        >
          {props.children}
        </div>
      </MorphSurface>
    </div>
  )
}
