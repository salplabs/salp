import { classes } from '../classes'
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { radioTabStop, stepRadio } from '../controls/radio'
import { ButtonFrame, type ButtonProps } from '../button'
import { Menu } from '../overlays/menu'
import { Tooltip } from '../overlays/tooltip'
import { ToolbarButton } from '../toolbar'

type SegmentedControlOption<T extends string> = {
  value: T
  label: string
  icon?: string
  disabled?: boolean
}

type SegmentedControlProps<T extends string> = {
  label: string
  value: T
  options: readonly SegmentedControlOption<T>[]
  onValueChange(value: T): void
  disabled?: boolean
  /**
   * What happens once even the narrowest form does not fit: `truncate` (the
   * default) gives every option an equal share and cuts its label with an
   * ellipsis; `menu` keeps the options that fit, with the selected one, and
   * moves the rest into a trailing "More options" menu.
   */
  overflow?: 'truncate' | 'menu'
  /** `fill` shares the whole row equally and raises the selected option, for a choice on a page. */
  layout?: 'fit' | 'fill'
  class?: string
}

// How the options show, from widest to narrowest. `both` is icon and label (or the label
// when no option has an icon); the last two are the overflow steps.
type Step = 'both' | 'labels' | 'icons' | 'truncate' | 'menu'

// The track's padding and gap, and the "More options" trigger, in px (`p-0.5`, `gap-0.5`, `xs`).
const PADDING = 4
const GAP = 2
const TRIGGER = 24
const RAISED =
  'bg-[var(--salp-surface)]! text-[var(--salp-text-highlighted)]! shadow-[var(--salp-shadow-raised)]! dark:bg-[var(--salp-surface-accented)]!'

/**
 * A compact exclusive choice, independent of tab panels. It is as wide as its
 * options (never wider than its row) and keeps them on one line. When they do
 * not fit, it first drops the icons beside the labels, then, if every option
 * has an icon, shows the icons alone, each named by a tooltip. Past that it
 * truncates the labels or collapses options into a menu (see `overflow`).
 */
export function SegmentedControl<T extends string>(props: SegmentedControlProps<T>) {
  const steps = createMemo<readonly Step[]>(() => {
    const iconed = props.options.filter(option => option.icon).length
    const list: Step[] = iconed ? ['both', 'labels'] : ['both']
    if (iconed && iconed === props.options.length) list.push('icons')
    // Icons alone have no label to cut, so only a menu can narrow them further.
    if (props.overflow === 'menu') list.push('menu')
    else if (list.at(-1) !== 'icons') list.push('truncate')
    return list
  })
  const [index, setStep] = createSignal(0)
  // A step that leaves the track as wide as before (capped by the row) resizes nothing, so the
  // observer stays quiet: measure the new step on the next frame instead.
  let frame = 0
  let disposed = false
  const setIndex = (next: number) => {
    setStep(next)
    if (typeof requestAnimationFrame === 'undefined') return
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      if (!disposed) measure()
    })
  }
  const at = () => Math.min(index(), steps().length - 1)
  const step = () => steps()[at()]!
  // The overflow steps keep the narrowest form's content.
  const form = () => (step() === 'truncate' || step() === 'menu' ? steps()[at() - 1]! : step())
  const showIcon = () => form() !== 'labels'
  const showLabel = () => form() !== 'icons'
  const [room, setRoom] = createSignal(Number.POSITIVE_INFINITY)
  const [widths, setWidths] = createSignal<readonly number[]>([])
  const [cut, setCut] = createSignal<ReadonlySet<string>>(new Set())
  let row: HTMLDivElement | undefined
  let track: HTMLElement | undefined
  // The width each step needed, measured when it overflowed; a step returns once the row has it.
  let needed: number[] = []

  // In the menu step: the options that fit, in order, always with the selected one.
  const shown = createMemo(() => {
    if (step() !== 'menu') return props.options
    const sizes = widths()
    if (sizes.length !== props.options.length) return props.options
    const options = props.options
    const selected = options.findIndex(option => option.value === props.value)
    let budget = room() - PADDING - GAP - TRIGGER
    const keep = new Set<number>()
    if (selected >= 0) {
      keep.add(selected)
      budget -= sizes[selected]!
    }
    for (let i = 0; i < options.length; i++) {
      if (keep.has(i)) continue
      if (sizes[i]! + GAP > budget) break
      keep.add(i)
      budget -= sizes[i]! + GAP
    }
    return options.filter((_, i) => keep.has(i))
  })
  const hidden = createMemo(() =>
    step() === 'menu' ? props.options.filter(option => !shown().includes(option)) : []
  )

  const items = () => (track ? [...track.querySelectorAll<HTMLElement>('[data-segment]')] : [])
  const measure = () => {
    if (!row || !track) return
    setRoom(row.clientWidth)
    const current = untrack(at)
    const list = untrack(steps)
    const overflowing = track.scrollWidth > track.clientWidth + 1
    if (current < list.length - 1 && overflowing) {
      needed[current] = track.scrollWidth
      // The menu step fits options by the widths they have in the narrowest form.
      if (list[current + 1] === 'menu') setWidths(items().map(item => item.offsetWidth))
      setIndex(current + 1)
    } else if (current > 0 && row.clientWidth >= (needed[current - 1] ?? Infinity)) {
      setIndex(current - 1)
    }
    if (untrack(step) === 'truncate') {
      // Only a label the ellipsis cut needs a tooltip.
      const labels = items().filter(item => {
        const label = item.querySelector<HTMLElement>('[data-slot="label"]')
        return label !== null && label.scrollWidth > label.clientWidth + 1
      })
      const next = new Set(labels.map(item => item.dataset.segment!))
      const previous = untrack(cut)
      if (next.size !== previous.size || [...next].some(value => !previous.has(value))) setCut(next)
    } else if (untrack(cut).size) setCut(new Set<string>())
  }
  // New options need their own widths: start again from the widest form.
  createEffect(
    () =>
      props.options
        .map(option => `${option.value}\0${option.label}\0${option.icon ?? ''}`)
        .join('\n'),
    () => {
      needed = []
      setWidths([])
      setIndex(0)
    }
  )
  onSettled(() => {
    if (typeof ResizeObserver === 'undefined' || !row) return
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    if (track) observer.observe(track)
    return () => {
      disposed = true
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  })

  const stop = radioTabStop({
    get options() {
      return shown()
    },
    get value() {
      return props.value
    },
    get disabled() {
      return props.disabled
    }
  })
  const truncating = () => step() === 'truncate'
  const fills = () => props.layout === 'fill'
  return (
    // The row spans the room it has (shrinking beside siblings), so it measures what would fit.
    <div ref={row} class="w-full min-w-0">
      <div
        ref={element => {
          track = element
        }}
        role="radiogroup"
        aria-label={props.label}
        aria-disabled={props.disabled ? 'true' : undefined}
        onKeyDown={stepRadio}
        class={classes(
          'items-center gap-0.5 p-0.5 align-middle',
          fills()
            ? 'rounded-lg bg-[var(--salp-surface-elevated)]'
            : 'rounded-md bg-[var(--salp-surface-muted)]',
          // Truncating, the options share the whole row; otherwise the track is as wide as they are.
          truncating()
            ? 'flex w-full overflow-hidden'
            : fills()
              ? 'flex w-full overflow-x-auto [scrollbar-width:none]'
              : 'inline-flex max-w-full overflow-x-auto [scrollbar-width:none]',
          props.class
        )}
      >
        <For each={shown()}>
          {option => {
            const named = () => !showLabel() || cut().has(option.value)
            const checked = () => props.value === option.value
            const disabled = () => !!(props.disabled || option.disabled)
            const segment = (hint?: ButtonProps) => (
              <ButtonFrame
                {...hint}
                role="radio"
                data-segment={option.value}
                aria-checked={checked() ? 'true' : 'false'}
                aria-disabled={disabled() ? 'true' : undefined}
                tabindex={stop() === option.value ? 0 : -1}
                disabled={disabled()}
                active={checked()}
                tone={checked() && !fills() ? 'primary' : 'default'}
                variant="ghost"
                size={fills() ? 'sm' : 'xs'}
                icon={showIcon() ? option.icon : undefined}
                aria-label={showLabel() ? undefined : option.label}
                class={classes(
                  'whitespace-nowrap',
                  truncating() ? 'min-w-0 flex-1!' : fills() ? 'min-w-fit flex-1!' : 'shrink-0',
                  fills() && (checked() ? RAISED : 'text-[var(--salp-text-muted)]!')
                )}
                onClick={() =>
                  untrack(() => {
                    if (!checked()) props.onValueChange(option.value)
                  })
                }
              >
                {showLabel() ? option.label : undefined}
              </ButtonFrame>
            )
            return (
              <Show when={named()} fallback={segment()}>
                <Tooltip content={option.label} trigger={hint => segment(hint)} />
              </Show>
            )
          }}
        </For>
        <Show when={hidden().length}>
          <Menu
            ariaLabel="More options"
            disabled={props.disabled}
            groups={[
              hidden().map(option => ({
                id: option.value,
                label: option.label,
                iconName: option.icon,
                disabled: option.disabled,
                onSelect: () => props.onValueChange(option.value)
              }))
            ]}
            renderTrigger={attributes => (
              <ToolbarButton
                {...attributes}
                icon="ellipsis"
                label="More options"
                size="xs"
                variant="ghost"
                class="shrink-0"
              />
            )}
          />
        </Show>
      </div>
    </div>
  )
}
