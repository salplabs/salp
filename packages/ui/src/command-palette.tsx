import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  For,
  Show,
  useContext
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem as UiCommandItem,
  CommandList
} from '@ui-sdk/solid/command'
import { Dialog } from './overlays'
import { PanelListFrame, panelListStyles as p, PANEL_LIST_ROW_HEIGHT } from './panel-list'
import { panelWindow } from './panel-window'
import { Icon, Kbd, Spinner } from './primitives'
import { classes } from './classes'

export type CommandItem = {
  id: string
  label: string
  description?: string
  icon?: string
  shortcut?: string
  disabled?: boolean
}
export type CommandPaletteProps<TItem extends CommandItem = CommandItem> = {
  open: boolean
  onOpenChange(open: boolean): void
  query: string
  onQueryChange(query: string): void
  items: readonly TItem[]
  onSelect(id: string): void
  /** Keep the palette open while a selection is processed. */
  closeOnSelect?: boolean
  title?: string
  placeholder?: string
  loading?: boolean
  error?: string | null
  emptyText?: string
  description?: string
  searchIcon?: string
  /** Label for the Enter key in the default footer. */
  selectLabel?: string
  class?: string
  emptyContent?: JSX.Element
  /** Optional filter controls, displayed between the search field and results. */
  filters?: JSX.Element
  footer?: JSX.Element
  inputRef?: (input: HTMLInputElement) => void
  onAfterClose?: () => void
  renderLeading?: (item: TItem) => JSX.Element
  renderLabel?: (item: TItem) => JSX.Element
  renderShortcut?: (item: TItem) => JSX.Element
}

const ROW_HEIGHT = PANEL_LIST_ROW_HEIGHT
export const COMMAND_RESULTS_HEIGHT = 336

export type CommandRootProps<TItem extends CommandItem> = Pick<
  CommandPaletteProps<TItem>,
  'open' | 'query' | 'onQueryChange' | 'items' | 'onSelect' | 'onOpenChange' | 'closeOnSelect'
> & {
  loading?: boolean
  class?: JSX.ClassValue
  children?: JSX.Element
}

type CommandView = {
  items(): readonly CommandItem[]
  current(): number
  scrollTop(): number
  scrolled(top: number): void
  viewport(element: HTMLElement): void
}
const CommandViewContext = createContext<CommandView>()

/**
 * ui-sdk's command list over host-ranked results. Only rows near the viewport render;
 * ui-sdk keeps every result reachable by keyboard and points the field at the highlight.
 */
export function CommandRoot<TItem extends CommandItem>(props: CommandRootProps<TItem>) {
  // Select scalar fields before deriving writable state: a host may publish
  // a new snapshot for icon or status changes without changing this search.
  const query = createMemo(() => props.query)
  const open = createMemo(() => props.open)
  const items = createMemo(() => props.items)
  const entries = createMemo(() =>
    items().map(item => ({ value: item.id, label: item.label, disabled: item.disabled }))
  )
  // The highlight goes back to the first enabled result when the host searches, reopens or replaces results.
  const [active, setActive] = createSignal(() => {
    query()
    open()
    return items().findIndex(item => !item.disabled)
  })
  const current = createMemo(() => {
    const index = active()
    return index >= 0 && props.items[index] && !props.items[index]!.disabled
      ? index
      : props.items.findIndex(item => !item.disabled)
  })
  const [scrollTop, setScrollTop] = createSignal(() => {
    query()
    open()
    return 0
  })
  let viewport: HTMLElement | undefined
  const reveal = (index: number) => {
    if (!viewport || index < 0) return
    if (index * ROW_HEIGHT < viewport.scrollTop) viewport.scrollTop = index * ROW_HEIGHT
    else if ((index + 1) * ROW_HEIGHT > viewport.scrollTop + COMMAND_RESULTS_HEIGHT)
      viewport.scrollTop = (index + 1) * ROW_HEIGHT - COMMAND_RESULTS_HEIGHT
    setScrollTop(viewport.scrollTop)
  }
  createEffect(
    () => [query(), open()],
    () => {
      if (viewport) viewport.scrollTop = 0
    }
  )
  return (
    <CommandViewContext
      value={{
        items,
        current,
        scrollTop,
        scrolled: setScrollTop,
        viewport: element => {
          viewport = element
        }
      }}
    >
      <Command
        class={props.class}
        items={entries()}
        filter={false}
        value={props.items[current()]?.id ?? null}
        onValueChange={(_, details) => {
          setActive(details.index)
          reveal(details.index)
        }}
        query={props.query}
        onQueryChange={next => props.onQueryChange(next)}
        status={props.loading ? 'loading' : 'idle'}
        onAction={id => {
          props.onSelect(id)
          if (props.closeOnSelect !== false) props.onOpenChange(false)
        }}
      >
        {props.children}
      </Command>
    </CommandViewContext>
  )
}

function useCommandView() {
  const view = useContext(CommandViewContext)
  if (!view) throw new Error('Command parts need a CommandRoot')
  return view
}

export type CommandSearchFieldProps = {
  disabled?: boolean
  expanded: boolean
  label: string
  placeholder: string
  loading?: boolean
  inputRef?: (input: HTMLInputElement) => void
  icon?: string
  class?: JSX.ClassValue
  inputClass?: JSX.ClassValue
  /** Imperative input events for a presentation that opens from its field. */
  onFocus?: JSX.EventHandler<HTMLInputElement, FocusEvent>
  onPointerDown?: JSX.EventHandler<HTMLInputElement, PointerEvent>
  trailing?: JSX.Element
}

const COLLAPSED_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Enter'])

/** The combobox input; collapsed presentations keep the same node and report aria-expanded="false". */
export function CommandSearchField(props: CommandSearchFieldProps) {
  return (
    <div
      class={classes(
        'salp-command-search flex items-center text-[var(--salp-text-dimmed)]',
        props.class
      )}
      data-slot="search"
    >
      <Icon name={props.icon ?? 'search'} />
      <CommandInput
        ref={(element: HTMLInputElement) => props.inputRef?.(element)}
        aria-label={props.label}
        placeholder={props.placeholder}
        class={classes(
          'min-w-0 w-0 flex-1 select-text bg-transparent font-sans text-[var(--salp-text)] outline-none placeholder:text-[var(--salp-text-dimmed)]',
          props.inputClass
        )}
        render={(input: JSX.HTMLAttributes<HTMLInputElement>) => (
          <input
            {...input}
            disabled={props.disabled}
            // The folded pill hides its results; the field still owns them.
            aria-expanded={props.expanded ? 'true' : 'false'}
            aria-controls={props.expanded ? input['aria-controls'] : undefined}
            aria-activedescendant={props.expanded ? input['aria-activedescendant'] : undefined}
          />
        )}
        onKeyDown={(event: KeyboardEvent) => {
          // A folded pill only takes text; its hidden results don't run or navigate.
          if (!props.expanded && COLLAPSED_KEYS.has(event.key)) event.preventDefault()
        }}
        onFocus={(event: FocusEvent & { currentTarget: HTMLInputElement; target: Element }) =>
          props.onFocus?.(event)
        }
        onPointerDown={(
          event: PointerEvent & { currentTarget: HTMLInputElement; target: Element }
        ) => props.onPointerDown?.(event)}
      />
      <Show when={props.loading && props.expanded}>
        <Spinner label="Loading results" class="shrink-0" />
      </Show>
      {props.trailing}
    </div>
  )
}

export type CommandResultsProps<TItem extends CommandItem> = Pick<
  CommandPaletteProps<TItem>,
  | 'loading'
  | 'error'
  | 'emptyText'
  | 'emptyContent'
  | 'renderLeading'
  | 'renderLabel'
  | 'renderShortcut'
>

const EMPTY_STATE =
  'salp-empty-state grid min-h-32 content-center justify-items-center gap-2 p-8 text-center text-ui text-[var(--salp-text-muted)]'

/** Virtual listbox rows; the pointer and keys move the highlight while focus stays in the field. */
export function CommandResults<TItem extends CommandItem>(props: CommandResultsProps<TItem>) {
  const view = useCommandView()
  const items = () => view.items() as readonly TItem[]
  const range = createMemo(() =>
    panelWindow(items().length, ROW_HEIGHT, view.scrollTop(), COMMAND_RESULTS_HEIGHT, 3, true)
  )
  const rows = createMemo(() => {
    const { start, end } = range()
    const visible = items()
      .slice(start, end)
      .map((item, offset) => ({ item, index: start + offset }))
    const index = view.current()
    // A combobox's active descendant must remain in the DOM after manual scrolling.
    if (index >= 0 && (index < start || index >= end))
      visible.push({ item: items()[index]!, index })
    return visible
  })
  return (
    <PanelListFrame>
      <Show when={!items().length}>
        <Show
          when={props.error && !props.loading}
          fallback={
            <CommandEmpty class={EMPTY_STATE}>
              {props.emptyContent ??
                (props.loading ? 'Loading…' : (props.emptyText ?? 'No results'))}
            </CommandEmpty>
          }
        >
          <div role="alert" class={EMPTY_STATE}>
            {props.error}
          </div>
        </Show>
      </Show>
      <CommandList
        ref={view.viewport}
        class="salp-command-results overflow-auto py-1.5 empty:hidden"
        aria-label="Results"
        style={{ 'max-height': `${COMMAND_RESULTS_HEIGHT}px` }}
        onScroll={(event: Event & { currentTarget: HTMLElement }) =>
          view.scrolled(event.currentTarget.scrollTop)
        }
      >
        <Show when={items().length}>
          <div style={{ height: `${items().length * ROW_HEIGHT}px`, position: 'relative' }}>
            <For each={rows()}>
              {row => (
                <UiCommandItem
                  value={row.item.id}
                  label={row.item.label}
                  disabled={row.item.disabled}
                  index={row.index}
                  aria-label={row.item.label}
                  aria-description={row.item.description}
                  class="salp-command-item group/command mx-1.5 flex cursor-default select-none items-center gap-3 rounded-md px-3 py-0 hover:bg-[var(--salp-state-hover)] data-[highlighted]:bg-[var(--salp-state-selected)] data-[highlighted]:text-[var(--salp-state-text)] data-[highlighted]:shadow-[var(--salp-shadow-raised)] data-[highlighted]:hover:bg-[var(--salp-state-selected-hover)] data-[disabled]:opacity-40 [&>.salp-icon]:size-[1.125rem] [&>.salp-icon]:shrink-0 [&>.salp-icon]:text-[var(--salp-text-muted)] data-[highlighted]:[&>.salp-icon]:text-[var(--salp-state-text)] transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none"
                  style={{
                    position: 'absolute',
                    inset: '0 0 auto',
                    height: `${ROW_HEIGHT}px`,
                    transform: `translateY(${row.index * ROW_HEIGHT}px)`
                  }}
                >
                  {props.renderLeading ? (
                    props.renderLeading(row.item)
                  ) : (
                    <Show when={row.item.icon}>
                      {icon => (
                        <span class={p.iconTile} aria-hidden="true">
                          <Icon name={icon()} />
                        </span>
                      )}
                    </Show>
                  )}
                  <span class={p.text}>
                    <strong
                      class={classes(
                        p.label,
                        'group-data-[highlighted]/command:font-semibold group-data-[highlighted]/command:text-[var(--salp-state-text)]'
                      )}
                    >
                      {props.renderLabel ? props.renderLabel(row.item) : row.item.label}
                    </strong>
                    <Show when={row.item.description}>
                      {description => (
                        // Named by aria-description; the visible line isn't part of the name.
                        <small class={p.description} aria-hidden="true">
                          {description()}
                        </small>
                      )}
                    </Show>
                  </span>
                  {props.renderShortcut ? (
                    props.renderShortcut(row.item)
                  ) : (
                    <Show when={row.item.shortcut}>{shortcut => <Kbd>{shortcut()}</Kbd>}</Show>
                  )}
                </UiCommandItem>
              )}
            </For>
          </div>
        </Show>
      </CommandList>
    </PanelListFrame>
  )
}

/** Shared placement for application-owned search filters. */
export function CommandFilters(props: { children?: JSX.Element }) {
  return (
    <Show when={props.children}>
      <div
        role="group"
        aria-label="Filters"
        class="salp-command-filters flex flex-wrap items-center gap-1 border-b border-[var(--salp-divider-color)] px-2 py-1.5"
      >
        {props.children}
      </div>
    </Show>
  )
}

/** Shared keyboard help and count for command dialogs and project search. */
export function CommandKeyHints(props: { count: number; selectLabel?: string }) {
  return (
    <div class="salp-command-key-hints flex w-full flex-wrap items-center gap-4 [&>span]:inline-flex [&>span]:items-center [&>span]:gap-1">
      <span>
        <Kbd size="xs">↑</Kbd>
        <Kbd size="xs">↓</Kbd> Navigate
      </span>
      <span>
        <Kbd size="xs">Enter</Kbd> {props.selectLabel ?? 'Select'}
      </span>
      <span>
        <Kbd size="xs">Esc</Kbd> Close
      </span>
      <Show when={props.count}>
        <span class="salp-command-result-count ms-auto tabular-nums">
          {props.count} {props.count === 1 ? 'result' : 'results'}
        </span>
      </Show>
    </div>
  )
}

export function CommandFooter(props: {
  count: number
  error?: string | null
  footer?: JSX.Element
  selectLabel?: string
}) {
  return (
    <div class="salp-command-footer flex flex-col items-stretch gap-3 border-t border-[var(--salp-divider-color)] px-[1.125rem] py-3 text-2xs text-[var(--salp-text-muted)]">
      <Show when={props.error && props.count > 0}>
        <span role="alert">{props.error}</span>
      </Show>
      {props.footer ?? <CommandKeyHints count={props.count} selectLabel={props.selectLabel} />}
    </div>
  )
}

/** Ranking and fetching stay with the host; this view keeps all prefiltered matches. */
export function CommandPalette<TItem extends CommandItem>(props: CommandPaletteProps<TItem>) {
  let input: HTMLInputElement | undefined
  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      onAfterClose={props.onAfterClose}
      initialFocus={() => input}
      size="lg"
      title={props.title ?? 'Commands'}
      description={
        props.description ?? 'Search and select a command. Use the arrow keys to navigate.'
      }
      class={`salp-command-dialog w-[min(42rem,100%)]! [&_.salp-dialog-header]:p-0 [&_.salp-dialog-heading]:sr-only [&_.salp-dialog-close]:absolute [&_.salp-dialog-close]:end-1.5 [&_.salp-dialog-close]:top-1.5 [&_.salp-dialog-close]:mt-0 [&_.salp-dialog-close]:me-0 [&_.salp-dialog-close]:z-1 [&_.salp-dialog-body]:p-0 ${props.class ?? ''}`}
    >
      <CommandRoot
        open={props.open}
        onOpenChange={props.onOpenChange}
        query={props.query}
        onQueryChange={props.onQueryChange}
        items={props.items}
        onSelect={props.onSelect}
        closeOnSelect={props.closeOnSelect}
        loading={props.loading}
        class="flex min-h-0 flex-col"
      >
        <CommandSearchField
          expanded={props.open}
          label={props.title ?? 'Commands'}
          placeholder={props.placeholder ?? 'Type a command…'}
          icon={props.searchIcon}
          loading={props.loading}
          inputRef={element => {
            input = element
            props.inputRef?.(element)
          }}
          class="h-10 gap-2 border-b border-[var(--salp-divider-color)] ps-[9px] pe-12 [&>.salp-icon]:size-3.5 [&>.salp-icon]:shrink-0"
          inputClass="text-ui leading-5"
        />
        <CommandFilters>{props.filters}</CommandFilters>
        <CommandResults
          loading={props.loading}
          error={props.error}
          emptyText={props.emptyText}
          emptyContent={props.emptyContent}
          renderLeading={props.renderLeading}
          renderLabel={props.renderLabel}
          renderShortcut={props.renderShortcut}
        />
        <CommandFooter
          count={props.items.length}
          error={props.error}
          footer={props.footer}
          selectLabel={props.selectLabel}
        />
      </CommandRoot>
    </Dialog>
  )
}
