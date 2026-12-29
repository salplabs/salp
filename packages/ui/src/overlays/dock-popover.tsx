import { type JSX } from '@solidjs/web'
import { createEffect, createSignal, Show } from 'solid-js'
import { Popover } from './popover'

/**
 * Edits what the dock picked in a floating panel beside it, so the dock keeps
 * its room. The panel follows the picked element (`selected`, inside `root`)
 * as it moves or re-renders; closing it keeps the pick, and pressing any
 * pickable element (`pickable`) brings it back.
 */
export function createDockPopover(props: {
  /** Changes whenever the pick does; null while nothing is picked. */
  pick: () => unknown
  /** The picked element, or where it is if a canvas draws it. */
  selected: string | (() => DOMRect | null)
  pickable: string
}) {
  let root: HTMLElement | undefined
  const [open, setOpen] = createSignal(false)
  // A new pick opens the panel; clearing it closes it.
  createEffect(props.pick, pick => {
    setOpen(pick !== null && pick !== undefined)
  })
  let last: DOMRectReadOnly | { x: number; y: number; width: number; height: number } = {
    x: 0,
    y: 0,
    width: 0,
    height: 0
  }
  const anchor = {
    getBoundingClientRect: () => {
      const { selected } = props
      last =
        (typeof selected === 'string'
          ? root?.querySelector(selected)?.getBoundingClientRect()
          : selected()) ?? last
      return last
    }
  }
  return {
    root: (element: HTMLElement) => {
      root = element
    },
    open,
    setOpen,
    anchor,
    /** On the dock: a press on a pickable element reopens the panel for it. */
    onClick: (event: MouseEvent) => {
      if ((event.target as Element | null)?.closest(props.pickable)) setOpen(true)
    }
  }
}

export type DockPopoverState = ReturnType<typeof createDockPopover>

export function DockPopover(props: {
  popover: DockPopoverState
  ariaLabel: string
  children: JSX.Element
}) {
  return (
    <Show when={props.popover.open()}>
      <Popover
        open
        onOpenChange={open => props.popover.setOpen(open)}
        anchor={props.popover.anchor}
        placement="top-start"
        initialFocus="none"
        variant="bare"
        ariaLabel={props.ariaLabel}
        class="w-[min(26rem,calc(100vw-1rem))]"
      >
        <div class="flex max-h-[min(34rem,80vh)] min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] shadow-xl">
          {props.children}
        </div>
      </Popover>
    </Show>
  )
}
