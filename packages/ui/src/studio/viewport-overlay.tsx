import { classes } from '../classes'
import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon, type Tone } from '../primitives'
import { Toolbar, ToolbarTooltipPlacement } from '../toolbar'
import { MorphToolbar, type MorphToolbarTool } from '../morph/toolbar'

export const VIEWPORT_GLASS =
  'pointer-events-auto border border-[var(--salp-border)]/60 bg-[var(--salp-surface)]/88 shadow-[0_4px_16px_-6px_rgb(0_0_0/0.35)] backdrop-blur-md'

export type ViewportBarProps = {
  ariaLabel: string
  children: JSX.Element
  /** `toolbar` gives arrow-key semantics to assistive technology; `group` for mixed content. */
  role?: 'toolbar' | 'group'
  class?: string
  /** Keep one row; for short bars that never need to wrap. */
  nowrap?: boolean
}

/** Translucent control bar floating over a 3D viewport. */
export function ViewportBar(props: ViewportBarProps) {
  const barClass = () =>
    classes(
      `${VIEWPORT_GLASS} flex min-h-8 min-w-0 ${props.nowrap ? 'flex-nowrap' : 'flex-wrap'} items-center gap-1 rounded-lg px-1 py-0.5 text-xs text-[var(--salp-text)]`,
      props.class
    )
  return (
    <Show
      when={props.role !== 'group'}
      fallback={
        <div role="group" aria-label={props.ariaLabel} class={barClass()}>
          {props.children}
        </div>
      }
    >
      <Toolbar ariaLabel={props.ariaLabel} class={barClass()}>
        {props.children}
      </Toolbar>
    </Show>
  )
}

export function ViewportBarDivider() {
  return <span aria-hidden="true" class="mx-0.5 h-4 w-px shrink-0 bg-[var(--salp-divider-color)]" />
}

/** A titled segment inside a ViewportBar, for example the active tool. */
export function ViewportBarLabel(props: {
  icon?: string
  children: JSX.Element
  tone?: Tone
  class?: string
}) {
  return (
    <span
      class={classes(
        'flex shrink-0 items-center gap-1.5 px-1 font-medium',
        props.tone === 'primary'
          ? 'text-[var(--salp-accent)]'
          : 'text-[var(--salp-text-highlighted)]',
        props.class
      )}
    >
      <Show when={props.icon}>
        <Icon name={props.icon!} size="sm" class="text-[var(--salp-accent)]" />
      </Show>
      {props.children}
    </span>
  )
}

/** Every studio places viewport chrome in the same spots so moving between studios never means hunting for controls:
 * view controls top-start, orientation top-end, tool options top-center, tool rail start (ViewportToolRail),
 * transport or hotbar bottom-center, readouts bottom-start/end (ViewportStatus). */
export type ViewportSlotPosition =
  | 'top-start'
  | 'top-center'
  | 'top-end'
  | 'bottom-start'
  | 'bottom-center'
  | 'bottom-end'
  | 'center'
// Centered slots span the viewport and hug their content: anchored at its middle, they could only
// grow to half of it before their bars wrapped.
const SLOT: Record<ViewportSlotPosition, string> = {
  'top-start': 'start-2 top-2 items-start',
  'top-center': 'inset-x-2 top-2 mx-auto w-fit items-center',
  'top-end': 'end-2 top-2 items-end',
  'bottom-start': 'start-2 bottom-2 items-start',
  'bottom-center': 'inset-x-2 bottom-2 mx-auto w-fit items-center',
  'bottom-end': 'end-2 bottom-2 items-end',
  center: 'inset-0 items-center justify-center'
}
export function ViewportSlot(props: {
  position: ViewportSlotPosition
  children: JSX.Element
  class?: string
}) {
  return (
    <div
      data-slot="viewport-slot"
      data-position={props.position}
      class={classes(
        `pointer-events-none absolute z-20 flex max-w-[calc(100%-1rem)] flex-col gap-1.5 [&>*]:pointer-events-auto ${SLOT[props.position]}`,
        props.class
      )}
    >
      {props.children}
    </div>
  )
}

export type ViewportTool = MorphToolbarTool & { description?: string }

/** The one tool surface of a canvas studio: a vertical glass rail on the viewport's leading edge.
 * Mode-specific options (snap, gizmo space, brush shape…) go in `children`; choosing a tool morphs the rail into them. */
export function ViewportToolRail(props: ViewportToolRailProps) {
  // Hints open away from the edge the rail hugs, for its own tools and for consumer options alike.
  return (
    <ToolbarTooltipPlacement value="right">
      <div
        data-slot="viewport-tool-rail"
        class={classes(
          `pointer-events-none absolute start-2 top-1/2 z-20 -translate-y-1/2`,
          props.class
        )}
      >
        <MorphToolbar
          ariaLabel={props.ariaLabel}
          tools={props.tools}
          value={props.value}
          onValueChange={props.onValueChange}
          orientation="vertical"
          surfaceClass={VIEWPORT_GLASS}
        >
          {props.children}
        </MorphToolbar>
      </div>
    </ToolbarTooltipPlacement>
  )
}
type ViewportToolRailProps = {
  ariaLabel: string
  tools: readonly ViewportTool[]
  value: string | null
  onValueChange: (id: string) => void
  children?: JSX.Element
  class?: string
}

export type ViewportNoticeProps = {
  icon?: string
  tone?: Tone
  children: JSX.Element
  actions?: JSX.Element
  /** Notices are informative by default; set `status` for live announcements. */
  role?: 'status' | 'note' | 'alert'
  class?: string
}

const NOTICE_TONE: Record<string, string> = {
  warning: 'border-[var(--salp-warning)]/40 text-[var(--salp-warning)]',
  danger: 'border-[var(--salp-danger)]/40 text-[var(--salp-danger)]',
  primary: 'text-[var(--salp-accent)]',
  success: 'text-[var(--salp-success)]',
  info: 'text-[var(--salp-info)]',
  default: 'text-[var(--salp-text-muted)]'
}

/** A compact message chip over a viewport, such as a hint, legend or recoverable problem. */
export function ViewportNotice(props: ViewportNoticeProps) {
  return (
    <div
      role={props.role}
      data-slot="viewport-notice"
      class={classes(
        `${VIEWPORT_GLASS} flex min-w-0 max-w-full items-center gap-2 rounded-lg px-2.5 py-1 text-2xs leading-4 ${NOTICE_TONE[props.tone ?? 'default']}`,
        props.class
      )}
    >
      <Show when={props.icon}>
        <Icon name={props.icon!} size="sm" class="shrink-0" />
      </Show>
      <div class="min-w-0 flex-1 text-[var(--salp-text)]">{props.children}</div>
      <Show when={props.actions}>
        <div class="flex shrink-0 items-center gap-1">{props.actions}</div>
      </Show>
    </div>
  )
}
