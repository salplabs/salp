import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Divider } from './layout'
import { Menu } from './overlays'
import type { MenuItem } from './overlays/menu-types'
import { Toolbar, ToolbarButton } from './toolbar'
import { classes } from './classes'

export type MenuToolbarProps = {
  /** The same descriptors a Menu takes; each group is separated by a divider. */
  groups: readonly (readonly MenuItem[])[]
  ariaLabel: string
  onSelect?: (id: string) => void
  size?: 'xs' | 'sm'
  class?: JSX.ClassValue
}

/**
 * One-click icon actions from menu descriptors. Labels become concise tooltips and
 * accessible names; items with children open their submenu from one icon. Actions that
 * do not fit collapse, in order, into a trailing "More actions" menu.
 */
export function MenuToolbar(props: MenuToolbarProps) {
  let root: HTMLDivElement | undefined
  const groups = createMemo(() => props.groups.filter(group => group.length))
  // Each group remembers where its first action sits in the flat order.
  const starts = createMemo(() =>
    groups().reduce<number[]>(
      (list, group, index) => [...list, index ? list[index - 1]! + groups()[index - 1]!.length : 0],
      []
    )
  )
  const total = () => groups().reduce((count, group) => count + group.length, 0)
  const [edges, setEdges] = createSignal<number[]>([])
  const [slot, setSlot] = createSignal(0)
  const [room, setRoom] = createSignal(Number.POSITIVE_INFINITY)
  const visible = createMemo(() => {
    const ends = edges()
    if (ends.length !== total() || (ends.at(-1) ?? 0) <= room()) return total()
    // Reserve the overflow trigger, which is as wide as one action.
    let count = 0
    while (count < ends.length && ends[count]! + slot() + 2 <= room()) count++
    return count
  })
  const overflow = createMemo(() =>
    groups()
      .map((group, index) => group.filter((_, offset) => starts()[index]! + offset >= visible()))
      .filter(group => group.length)
  )
  const measure = () => {
    if (!root) return
    const style = getComputedStyle(root)
    const padding = style.direction === 'rtl' ? style.paddingLeft : style.paddingRight
    setRoom(root.clientWidth - (Number.parseFloat(padding) || 0))
  }
  // Measure every action once per descriptor set, then hide from the tail as space runs out.
  createEffect(
    () =>
      (props.size ?? 'xs') +
      groups()
        .map(group => group.map(item => item.id).join('\0'))
        .join('\n'),
    () => {
      setEdges([])
      requestAnimationFrame(() => {
        if (!root) return
        const items = [...root.querySelectorAll<HTMLElement>('[data-menu-toolbar-item]')]
        setSlot(items[0]?.offsetWidth ?? 0)
        const rtl = getComputedStyle(root).direction === 'rtl'
        const width = root.clientWidth
        setEdges(
          items.map(item => (rtl ? width - item.offsetLeft : item.offsetLeft + item.offsetWidth))
        )
        measure()
      })
    }
  )
  onSettled(() => {
    measure()
    const observer =
      typeof ResizeObserver !== 'undefined' && root ? new ResizeObserver(measure) : undefined
    if (root) observer?.observe(root)
    return () => observer?.disconnect()
  })
  const run = (item: MenuItem) => {
    if (item.disabled || item.loading) return
    if (item.checked !== undefined) item.onCheckedChange?.(!item.checked)
    item.onSelect?.()
    props.onSelect?.(item.id)
  }
  return (
    <Toolbar
      ref={(element: HTMLDivElement) => {
        root = element
      }}
      ariaLabel={props.ariaLabel}
      class={classes(
        'salp-menu-toolbar relative flex min-w-0 items-center gap-0.5 overflow-hidden',
        props.class
      )}
    >
      <For each={groups()} keyed={false}>
        {(group, index) => (
          <>
            <Show when={index > 0 && starts()[index]! < visible()}>
              <Divider orientation="vertical" decorative spacing="xs" />
            </Show>
            <For each={group()} keyed={item => item.id}>
              {(item, offset) => (
                <span
                  data-menu-toolbar-item=""
                  class="inline-flex shrink-0"
                  hidden={starts()[index]! + offset() >= visible()}
                >
                  <Show
                    when={item().children?.some(entries => entries.length)}
                    fallback={
                      <ToolbarButton
                        icon={item().iconName ?? 'circle'}
                        label={item().label}
                        size={props.size ?? 'xs'}
                        variant="ghost"
                        tone={item().danger ? 'danger' : undefined}
                        disabled={item().disabled || item().loading}
                        active={item().checked}
                        aria-pressed={
                          item().checked === undefined
                            ? undefined
                            : item().checked
                              ? 'true'
                              : 'false'
                        }
                        onClick={() => run(item())}
                      />
                    }
                  >
                    <Menu
                      groups={item().children ?? []}
                      ariaLabel={item().label}
                      onSelect={props.onSelect}
                      disabled={item().disabled || item().loading}
                      renderTrigger={attributes => (
                        <ToolbarButton
                          {...attributes}
                          icon={item().iconName ?? 'ellipsis'}
                          label={item().label}
                          size={props.size ?? 'xs'}
                          variant="ghost"
                        />
                      )}
                    />
                  </Show>
                </span>
              )}
            </For>
          </>
        )}
      </For>
      <Show when={overflow().length}>
        <Menu
          groups={overflow()}
          ariaLabel="More actions"
          onSelect={props.onSelect}
          renderTrigger={attributes => (
            <ToolbarButton
              {...attributes}
              icon="ellipsis"
              label="More actions"
              size={props.size ?? 'xs'}
              variant="ghost"
              class="ms-auto shrink-0"
            />
          )}
        />
      </Show>
    </Toolbar>
  )
}
