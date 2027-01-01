import { createEffect, createMemo, createSignal, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './primitives'
import { ToolbarButton } from './toolbar'
import { Input } from './controls'
import { WindowNavigation } from './window-navigation'
import { Window, type WindowProps } from './window'
import {
  filterSidebarElements,
  type SidebarWindowElement,
  type SidebarWindowItem
} from './window-model'
import { classes } from './classes'

export type SidebarWindowProps = Omit<WindowProps, 'children' | 'bodyPadding'> & {
  elements: readonly SidebarWindowElement[]
  value: string | null
  onValueChange(value: string): void
  searchPlaceholder?: string
  searchable?: boolean
  collapsible?: boolean
  navigationLabel?: string
  height?: string
  /** Width of expanded navigation; content keeps its own scroll viewport. */
  navigationWidth?: string
  contentClass?: JSX.ClassValue
  /** Controlled search text. With onQueryChange, the caller owns filtering and navigation stays unfiltered. */
  query?: string
  onQueryChange?(query: string): void
  /** Content between the search field and the navigation, such as a filter shortcut. */
  navigationHeader?: JSX.Element
  /** Content pinned below the navigation. */
  navigationFooter?: JSX.Element
  /** Content scroll viewport, for callers that reveal entries inside it. */
  contentRef?(element: HTMLDivElement): void
  children: JSX.Element
}

/** A controlled navigation window; page state and operations remain with its caller. */
export function SidebarWindow(props: SidebarWindowProps) {
  const [localQuery, setLocalQuery] = createSignal('')
  const [collapsed, setCollapsed] = createSignal(false)
  const closedAtStart = () =>
    props.elements
      .filter(entry => entry.type === 'category' && entry.open === false)
      .map(entry => entry.id)
  const [closed, setClosed] = createSignal(untrack(closedAtStart))
  const controlled = () => !!props.onQueryChange
  const query = () => (controlled() ? (props.query ?? '') : localQuery())
  const setQuery = (value: string) =>
    controlled() ? props.onQueryChange!(value) : setLocalQuery(value)
  const elements = createMemo(() =>
    controlled() ? [...props.elements] : filterSidebarElements(props.elements, query())
  )
  let search: HTMLInputElement | undefined
  createEffect(
    () => props.open,
    (open, wasOpen) => {
      if (open && !wasOpen) {
        setLocalQuery('')
        setCollapsed(false)
        setClosed(untrack(closedAtStart))
      }
    }
  )
  const select = (item: SidebarWindowItem) => {
    if (!item.disabled) props.onValueChange(item.id)
  }
  /** Mod+F reaches the window search before nested controls and the browser. */
  const keydown = (event: KeyboardEvent) => {
    props.onKeyDown?.(event)
    if (
      event.defaultPrevented ||
      props.searchable === false ||
      event.key.toLowerCase() !== 'f' ||
      !(event.metaKey || event.ctrlKey) ||
      event.altKey ||
      event.shiftKey
    )
      return
    event.preventDefault()
    setCollapsed(false)
    queueMicrotask(() => {
      search?.focus()
      search?.select()
    })
  }
  return (
    <Window {...props} size={props.size ?? 'xl'} bodyPadding={false} onKeyDown={keydown}>
      <div
        class="flex min-h-0 overflow-hidden"
        style={{ height: props.height ?? 'min(76dvh, 44rem)' }}
      >
        <aside
          hidden={!props.elements.length}
          class="flex min-h-0 shrink-0 flex-col border-e border-[var(--salp-border)] transition-[width] duration-[var(--salp-motion-fast)]"
          style={{ width: collapsed() ? '3.25rem' : (props.navigationWidth ?? 'min(15rem, 34vw)') }}
        >
          <div class="flex min-h-12 shrink-0 items-center gap-1 p-2">
            <Show when={props.searchable !== false && !collapsed()}>
              <Input
                class="min-w-0 flex-1"
                size="sm"
                value={query()}
                onValueChange={setQuery}
                inputRef={element => {
                  search = element
                }}
                ariaLabel={props.searchPlaceholder ?? 'Filter navigation'}
                placeholder={props.searchPlaceholder ?? 'Filter…'}
                leading={<Icon name="search" />}
              />
            </Show>
            <Show when={props.collapsible !== false}>
              <ToolbarButton
                size="xs"
                variant="ghost"
                icon={collapsed() ? 'panel-left-open' : 'panel-left-close'}
                label={collapsed() ? 'Expand sidebar' : 'Collapse sidebar'}
                onClick={() => setCollapsed(!collapsed())}
              />
            </Show>
          </div>
          <Show when={!collapsed() && props.navigationHeader}>
            <div class="shrink-0 px-2 pb-1">{props.navigationHeader}</div>
          </Show>
          <WindowNavigation
            elements={elements()}
            value={props.value}
            collapsed={collapsed()}
            query={query()}
            closed={closed()}
            label={props.navigationLabel ?? `${props.title} navigation`}
            onSelect={select}
            onExpandedChange={(id, expanded) =>
              setClosed(values =>
                expanded ? values.filter(value => value !== id) : [...values, id]
              )
            }
          />
          <Show when={!collapsed() && props.navigationFooter}>
            <div class="shrink-0 border-t border-[var(--salp-border)] p-2">
              {props.navigationFooter}
            </div>
          </Show>
        </aside>
        <div
          ref={element => props.contentRef?.(element)}
          class={classes('min-h-0 min-w-0 flex-1 overflow-auto p-5 sm:p-7', props.contentClass)}
        >
          {props.children}
        </div>
      </div>
    </Window>
  )
}
