import {
  createMemo,
  createSignal,
  createUniqueId,
  For,
  omit,
  onSettled,
  Show,
  untrack
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import { createParts } from '@ui-sdk/solid/primitive'
import { actionList } from './action-list.primitive'
import { Divider } from './layout'
import { Icon } from './primitives'
import { overlayStyles as styles } from './overlays.styles'
import { MenuItemContent, menuItemDescribedBy } from './overlays/menu-entries'
import { resolveMenuAction } from './overlays/menu-action'
import type { MenuDensity, MenuItem } from './overlays/menu-types'
import { classes } from './classes'

const { Root, Item } = createParts(actionList, { root: 'div', item: 'button' })

const rowStyle = `${styles.menuItem} w-full text-start enabled:cursor-pointer`

export interface ActionListProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, 'onSelect'> {
  groups: readonly (readonly MenuItem[])[]
  ariaLabel: string
  onSelect?: (id: string) => void
  disabled?: boolean
  density?: MenuDensity
}

/** An inline menu for adjacent action panels; navigation never creates another popup. */
export function ActionList(props: ActionListProps) {
  const rest = omit(
    props,
    'groups',
    'ariaLabel',
    'onSelect',
    'disabled',
    'density',
    'class',
    'style'
  )
  const id = createUniqueId()
  const backId = `action-back-${id}`
  const [path, setPath] = createSignal<string[]>([])
  let element: HTMLDivElement | undefined
  let disposed = false
  onSettled(() => () => {
    disposed = true
  })
  const branch = createMemo(() => {
    let groups = props.groups
    const parents: MenuItem[] = []
    for (const id of path()) {
      const item = groups.flat().find(item => item.id === id)
      if (!item || item.disabled || item.loading || !item.children?.some(group => group.length))
        break
      parents.push(item)
      groups = item.children
    }
    return { groups: groups.filter(group => group.length), parents }
  })
  const opens = (item: MenuItem) => !!item.children?.some(group => group.length)
  const item = (key: string) =>
    branch()
      .groups.flat()
      .find(entry => entry.id === key)
  // A level swaps its rows, so focus lands once the new ones render.
  const focusLater = (key: () => string | undefined) =>
    queueMicrotask(() => {
      if (disposed) return
      const target = untrack(key)
      Array.from(element?.querySelectorAll<HTMLElement>('[data-action-id]') ?? [])
        .find(row => row.dataset.actionId === target)
        ?.focus({ preventScroll: true })
    })
  const enter = (entry: MenuItem) => {
    if (props.disabled || entry.disabled || entry.loading) return
    const ids = branch().parents.map(parent => parent.id)
    if (opens(entry)) {
      setPath([...ids, entry.id])
      focusLater(
        () =>
          branch()
            .groups.flat()
            .find(row => !row.disabled && !row.loading)?.id ?? backId
      )
      return
    }
    const current = resolveMenuAction(props.groups, [...ids, entry.id], props.disabled)
    if (!current) return
    if (current.checked !== undefined) current.onCheckedChange?.(!current.checked)
    if (!disposed) current.onSelect?.()
    if (!disposed) props.onSelect?.(current.id)
  }
  const back = () => {
    if (props.disabled) return
    const parents = branch().parents
    const previous = parents.at(-1)?.id
    setPath(parents.slice(0, -1).map(parent => parent.id))
    focusLater(() => previous)
  }
  return (
    <Root
      {...rest}
      style={props.style || undefined}
      ref={(el: HTMLDivElement) => {
        element = el
      }}
      aria-label={props.ariaLabel}
      disabled={props.disabled}
      nested={branch().parents.length > 0}
      onActivate={(key: string) => (key === backId ? back() : item(key) && enter(item(key)!))}
      onOpen={(key: string) => {
        const entry = item(key)
        if (entry) enter(entry)
      }}
      onBack={back}
      class={classes(
        'salp-action-list min-h-0 overflow-y-auto p-1 text-ui text-[var(--salp-text)]',
        props.class
      )}
    >
      <Show when={branch().parents.length}>
        <Item
          type="button"
          value={backId}
          disabled={props.disabled}
          class={rowStyle}
          data-action-id={backId}
          data-density={props.density ?? 'default'}
        >
          <Icon name="arrow-left" size={16} />
          <span class="min-w-0 flex-1 truncate">{branch().parents.at(-1)?.label}</span>
        </Item>
        <Divider spacing="xs" inset={4} />
      </Show>
      <For each={branch().groups} keyed={false}>
        {(group, index) => (
          <>
            <Show when={index > 0}>
              <Divider spacing="xs" inset={4} />
            </Show>
            <div role="group" class={styles.menuGroup}>
              <For each={group()} keyed={entry => entry.id}>
                {entry => (
                  <Item
                    type="button"
                    value={entry().id}
                    checked={entry().checked}
                    opens={opens(entry())}
                    disabled={props.disabled || entry().disabled || entry().loading}
                    aria-label={entry().label}
                    aria-describedby={menuItemDescribedBy(
                      entry(),
                      `action-description-${id}-${entry().id}`
                    )}
                    data-action-id={entry().id}
                    data-tone={entry().tone}
                    data-danger={entry().danger || undefined}
                    data-loading={entry().loading || undefined}
                    data-density={props.density ?? 'default'}
                    aria-busy={entry().loading ? 'true' : undefined}
                    class={rowStyle}
                  >
                    <MenuItemContent
                      item={entry()}
                      descriptionId={`action-description-${id}-${entry().id}`}
                    >
                      <Show when={opens(entry())}>
                        <Icon name="chevron-right" size={14} />
                      </Show>
                      <Show when={entry().checked}>
                        <Icon name="check" size={14} />
                      </Show>
                    </MenuItemContent>
                  </Item>
                )}
              </For>
            </div>
          </>
        )}
      </For>
    </Root>
  )
}
