import { children, createEffect, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Toolbar, ToolbarButton, ToolbarToggleButton } from '../toolbar'
import { prefersReducedMotion } from '../motion'
import { createMorphMotion, morphBorders } from './animation'
import { classes } from '../classes'

export type MorphToolbarTool = {
  id: string
  label: string
  icon: string
  shortcut?: string
  disabled?: boolean
}
export type MorphToolbarProps = {
  ariaLabel: string
  tools: readonly MorphToolbarTool[]
  value: string | null
  onValueChange: (id: string) => void
  /** The active tool's options. Choosing a tool that has options morphs the bar into them, led by that tool, which returns to all tools. */
  children?: JSX.Element
  /** Tool-independent actions after the tools, such as undo and redo. */
  actions?: JSX.Element
  orientation?: 'horizontal' | 'vertical'
  /** Surface treatment, for example viewport glass; defaults to the raised panel surface. */
  surfaceClass?: string
  class?: string
}

const SURFACE =
  'border border-[var(--salp-border)] bg-[var(--salp-surface)] shadow-[0_8px_24px_-12px_rgb(0_0_0/0.45)]'
const SPRING = { type: 'spring', duration: 0.32, bounce: 0.14 } as const
const px = (value: number) => `${value}px`

/** Offset from the surface's leading corner, so a shared tool rides along while a centered bar resizes. */
function leadingOffset(element: Element, surface: DOMRect, rtl: boolean) {
  const rect = element.getBoundingClientRect()
  return {
    x: rtl ? surface.right - rect.right : rect.left - surface.left,
    y: rect.top - surface.top
  }
}

/** A floating tool bar whose active tool opens into its options: the tool glides to the lead, the bar resizes, and the leading tool morphs back. */
export function MorphToolbar(props: MorphToolbarProps) {
  const options = children(() => props.children)
  const hasOptions = () =>
    options
      .toArray()
      .some(node => node !== null && node !== undefined && node !== false && node !== '')
  const [open, setOpen] = createSignal(false)
  // A tool without options keeps the tools in place; options that appear later (a selection) open in turn.
  const expanded = () => open() && hasOptions()
  const vertical = () => props.orientation === 'vertical'
  const active = () => props.tools.find(tool => tool.id === props.value)
  const motion = createMorphMotion()
  let surface!: HTMLDivElement, root!: HTMLDivElement, panel!: HTMLDivElement
  let revision = 0,
    animating = false,
    carryFocus = false
  const interact = (next: () => void) => {
    carryFocus = surface.contains(document.activeElement)
    next()
  }
  const choose = (id: string) =>
    interact(() => {
      if (id !== props.value) props.onValueChange(id)
      setOpen(true)
    })
  const back = () => interact(() => setOpen(false))

  function morph(toOptions: boolean) {
    const current = ++revision
    const from = toOptions ? root : panel,
      to = toOptions ? panel : root
    const toShared = to.querySelector<HTMLElement>('[data-morph-shared]')
    if (carryFocus && surface.contains(document.activeElement))
      toShared?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
    carryFocus = false
    if (prefersReducedMotion() || typeof surface.animate !== 'function') {
      motion.stop()
      motion.restore()
      animating = false
      return
    }
    const rtl = getComputedStyle(surface).direction === 'rtl'
    // Read the in-flight shape before releasing it; a settled bar already shows its new natural size.
    const box = surface.getBoundingClientRect()
    const fromShared = from.querySelector<HTMLElement>('[data-morph-shared]')
    const start = fromShared && leadingOffset(fromShared, box, rtl)
    const borders = morphBorders(surface)
    const size = animating
      ? { width: box.width, height: box.height }
      : { width: from.offsetWidth + borders.x, height: from.offsetHeight + borders.y }
    motion.stop()
    motion.restore()
    const end = toShared && leadingOffset(toShared, surface.getBoundingClientRect(), rtl)
    animating = true
    const runs = [
      motion.play(
        surface,
        {
          width: [px(size.width), px(to.offsetWidth + borders.x)],
          height: [px(size.height), px(to.offsetHeight + borders.y)]
        },
        SPRING
      ),
      motion.play(from, { opacity: [1, 0] }, { duration: 0.12, ease: 'easeOut' })
    ]
    if (fromShared) motion.pin(fromShared, { opacity: '0' })
    if (toShared && start && end)
      runs.push(
        motion.play(
          toShared,
          {
            transform: [
              `translate(${(rtl ? -1 : 1) * (start.x - end.x)}px, ${start.y - end.y}px)`,
              'none'
            ]
          },
          SPRING
        )
      )
    let index = 0
    for (const child of Array.from(to.children) as HTMLElement[]) {
      if (child === toShared) continue
      // The stagger delay is held inside the keyframes: an inline opacity pin would be restored later
      // and replay through the button's own opacity transition, blinking the icon out and back in.
      const delay = 0.05 + Math.min(index++, 6) * 0.025
      const duration = delay + 0.18
      runs.push(
        motion.play(
          child,
          { opacity: [0, 0, 1], filter: ['blur(2px)', 'blur(2px)', 'blur(0px)'] },
          { duration, times: [0, delay / duration, 1], ease: ['linear', [0.2, 0, 0, 1]] }
        )
      )
    }
    void Promise.all(runs).then(() => {
      if (current !== revision) return
      animating = false
      motion.restore()
    })
  }

  let shown = untrack(expanded)
  createEffect(expanded, next => {
    if (next === shown) return
    shown = next
    untrack(() => morph(next))
  })
  // Escape from the viewport or editor that holds the bar returns to every tool once nothing there claimed it,
  // so its own cancel steps (a stroke, a selection) run first; Escape inside the options is handled on the panel.
  const escape = (event: KeyboardEvent) => {
    const target = event.target
    if (
      event.key !== 'Escape' ||
      event.isComposing ||
      event.defaultPrevented ||
      !untrack(expanded) ||
      !(target instanceof Element) ||
      target === document.body ||
      target === document.documentElement ||
      !target.contains(surface)
    )
      return
    back()
  }
  onSettled(() => {
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('keydown', escape)
      revision++
      motion.stop()
      motion.restore()
    }
  })

  const divider = () => (
    <span
      aria-hidden="true"
      class={classes(
        'shrink-0 bg-[var(--salp-divider-color)]',
        vertical() ? 'my-0.5 h-px w-4' : 'mx-0.5 h-4 w-px'
      )}
    />
  )
  const view = (visible: boolean) => [
    'flex items-center gap-0.5 p-1',
    vertical() ? 'h-max flex-col' : 'w-max',
    visible ? 'relative' : 'pointer-events-none absolute start-0 top-0 opacity-0'
  ]
  return (
    <div
      ref={element => {
        surface = element
      }}
      data-slot="morph-toolbar"
      data-expanded={expanded() ? '' : undefined}
      class={classes(
        'relative overflow-hidden rounded-xl',
        props.surfaceClass ?? SURFACE,
        props.class
      )}
    >
      <Toolbar
        ref={(element: HTMLDivElement) => {
          root = element
        }}
        ariaLabel={props.ariaLabel}
        orientation={vertical() ? 'vertical' : 'horizontal'}
        inert={expanded()}
        aria-hidden={expanded() ? 'true' : undefined}
        class={view(!expanded())}
      >
        <For each={props.tools} keyed={tool => tool.id}>
          {tool => (
            <span
              class="relative flex"
              data-morph-shared={tool().id === props.value ? '' : undefined}
            >
              <ToolbarToggleButton
                size="sm"
                icon={tool().icon}
                label={tool().label}
                tooltip={tool().label}
                shortcuts={tool().shortcut ? [tool().shortcut!.toUpperCase()] : undefined}
                disabled={tool().disabled}
                pressed={props.value === tool().id}
                onPressedChange={() => choose(tool().id)}
              />
              <Show when={tool().id === props.value && hasOptions()}>
                <span
                  aria-hidden="true"
                  data-slot="morph-toolbar-options-hint"
                  class="pointer-events-none absolute bottom-[3px] end-[3px] size-[5px] bg-[var(--salp-accent)] opacity-80 [clip-path:polygon(100%_0,100%_100%,0_100%)] rtl:[clip-path:polygon(0_0,100%_100%,0_100%)]"
                />
              </Show>
            </span>
          )}
        </For>
        <Show when={props.actions}>
          {divider()}
          {props.actions}
        </Show>
      </Toolbar>
      <Toolbar
        ref={(element: HTMLDivElement) => {
          panel = element
        }}
        ariaLabel={`${active()?.label ?? 'Tool'} options`}
        orientation={vertical() ? 'vertical' : 'horizontal'}
        inert={!expanded()}
        aria-hidden={expanded() ? undefined : 'true'}
        data-morph-toolbar-options=""
        class={view(expanded())}
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.defaultPrevented) {
            event.preventDefault()
            back()
          }
        }}
      >
        <Show when={active()}>
          {tool => (
            <span class="flex" data-morph-shared="">
              <ToolbarButton
                size="sm"
                active
                icon={tool().icon}
                label="Show all tools"
                tooltip="All tools"
                shortcuts={['Esc']}
                onClick={back}
              />
            </span>
          )}
        </Show>
        {divider()}
        {options()}
      </Toolbar>
    </div>
  )
}
