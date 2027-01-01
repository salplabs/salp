import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Show,
  untrack,
  useContext
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import { createParts } from '@ui-sdk/solid/primitive'
import { announce } from './announce'
import { commandField } from './command-palette.primitive'
import { Dialog } from './overlays'
import { PanelListFrame, panelListStyles as p, PANEL_LIST_ROW_HEIGHT } from './panel-list'
import { Icon, Kbd, Spinner } from './primitives'
import { createRowPool } from './row-pool'
import { classes } from './classes'

const { Root: Field } = createParts(commandField, { root: 'input' })

export type CommandItem = {
  id: string
  label: string
  description?: string
  icon?: string
  shortcut?: string
  disabled?: boolean
}
/**
 * Results in the order they show. A long list only needs to create the items that someone looks
 * at, so `at` may return a new object each time. Changed results are a new object.
 */
export type CommandResultList<TItem> = {
  readonly length: number
  at(index: number): TItem | undefined
}
export type CommandPaletteProps<TItem extends CommandItem = CommandItem> = {
  open: boolean
  onOpenChange(open: boolean): void
  query: string
  onQueryChange(query: string): void
  items: CommandResultList<TItem>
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
  /** Rows are reused while the list scrolls, so these read the item where they show it. */
  renderLeading?: (item: () => TItem) => JSX.Element
  renderLabel?: (item: () => TItem) => JSX.Element
  renderShortcut?: (item: () => TItem) => JSX.Element
}

const NO_RESULTS: CommandResultList<never> = []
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
  id: string
  items(): CommandResultList<CommandItem>
  current(): number
  query(): string
  loading(): boolean
  scrollTop(): number
  scrolled(top: number): void
  viewport(element: HTMLElement): void
  search(query: string): void
  highlight(index: number): void
  /** Highlights the enabled result that is `step` further, starting over at the ends. */
  move(step: number): void
  run(index: number): void
}
const CommandViewContext = createContext<CommandView>()

const PAGE = 10
/** Typing pauses this long before a screen reader hears how many results are left. */
const ANNOUNCE_DELAY = 500

/** A search field over results that the host ranked. Only the rows near the viewport exist. */
export function CommandRoot<TItem extends CommandItem>(props: CommandRootProps<TItem>) {
  const id = createUniqueId()
  // A host may publish a new snapshot for icons or status without changing this search.
  const query = createMemo(() => props.query)
  const open = createMemo(() => props.open)
  const items = createMemo(() => props.items)
  /** The first enabled result from `index` on in one direction, or -1. */
  const enabledFrom = (index: number, step: 1 | -1) => {
    const list = items()
    for (let at = index; at >= 0 && at < list.length; at += step)
      if (!list.at(at)!.disabled) return at
    return -1
  }
  // The highlight goes back to the first enabled result when the host searches, reopens or replaces results.
  const [current, setCurrent] = createSignal(() => {
    query()
    open()
    return enabledFrom(0, 1)
  })
  const [scrollTop, setScrollTop] = createSignal(() => {
    query()
    open()
    return 0
  })
  let viewport: HTMLElement | undefined
  const reveal = (index: number) => {
    if (!viewport || index < 0) return
    const top = index * ROW_HEIGHT
    if (top < viewport.scrollTop) viewport.scrollTop = top
    else if (top + ROW_HEIGHT > viewport.scrollTop + COMMAND_RESULTS_HEIGHT)
      viewport.scrollTop = top + ROW_HEIGHT - COMMAND_RESULTS_HEIGHT
    setScrollTop(viewport.scrollTop)
  }
  createEffect(
    () => [query(), open()],
    () => {
      if (viewport) viewport.scrollTop = 0
    }
  )
  let announcing = false
  createEffect(
    () => ({ typed: query().trim(), count: items().length, loading: !!props.loading }),
    ({ typed, count, loading }, before) => {
      const asked = typed !== before?.typed || loading !== before.loading
      // A change of the count alone is announced only in place of one that is still to come.
      announcing = !!typed && (asked || announcing)
      if (!announcing) return
      const timer = setTimeout(() => {
        announcing = false
        announce(
          loading ? 'Loading results' : count === 1 ? '1 result' : `${count || 'No'} results`
        )
      }, ANNOUNCE_DELAY)
      return () => clearTimeout(timer)
    }
  )
  return (
    <CommandViewContext
      value={{
        id,
        items,
        current,
        query,
        loading: () => !!props.loading,
        scrollTop,
        scrolled: setScrollTop,
        viewport: element => {
          viewport = element
        },
        search: next => props.onQueryChange(next),
        highlight: index => {
          if (index >= 0 && index !== current() && !items().at(index)?.disabled) setCurrent(index)
        },
        move: step => {
          const { length } = items()
          if (!length) return
          const from = current()
          const target = from + step
          const isPage = Math.abs(step) > 1
          const direction = step > 0 ? 1 : -1
          let next: number
          if (isPage) {
            const edge = Math.max(0, Math.min(length - 1, target))
            next = enabledFrom(edge, direction)
            // Nothing enabled up to the end: the last one before it, but never backwards.
            if (next < 0) next = enabledFrom(edge, step > 0 ? -1 : 1)
            if (from >= 0 && (next - from) * direction <= 0) return
          } else {
            next = enabledFrom(from < 0 && step < 0 ? length - 1 : target, direction)
            if (next < 0) next = enabledFrom(step > 0 ? 0 : length - 1, direction)
          }
          if (next < 0) return
          setCurrent(next)
          reveal(next)
        },
        run: index => {
          const item = items().at(index)
          if (index < 0 || !item || item.disabled) return
          props.onSelect(item.id)
          if (props.closeOnSelect !== false) props.onOpenChange(false)
        }
      }}
    >
      <div class={classes(props.class)}>{props.children}</div>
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

const STEPS: Record<string, number> = {
  ArrowDown: 1,
  ArrowUp: -1,
  PageDown: PAGE,
  PageUp: -PAGE
}

/** The combobox input; collapsed presentations keep the same node and report aria-expanded="false". */
export function CommandSearchField(props: CommandSearchFieldProps) {
  const view = useCommandView()
  const indexOf = (id: string) => {
    const items = view.items()
    for (let index = 0; index < items.length; index++) if (items.at(index)!.id === id) return index
    return -1
  }
  const active = () => (props.expanded && view.current() >= 0 ? view.current() : undefined)
  const keyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
    let step = event.altKey || event.shiftKey ? undefined : STEPS[event.key]
    // As in other text fields on the Mac.
    if (event.ctrlKey && !event.metaKey && (event.key === 'n' || event.key === 'p'))
      step = event.key === 'n' ? 1 : -1
    if (step === undefined && event.key !== 'Enter') return
    event.preventDefault()
    // A folded pill only takes text; its hidden results don't run or navigate.
    if (!props.expanded) return
    if (step === undefined) view.run(view.current())
    else if (event.metaKey) view.move(step * view.items().length)
    else view.move(step)
  }
  return (
    <div
      class={classes(
        'salp-command-search flex items-center text-[var(--salp-text-dimmed)]',
        props.class
      )}
      data-slot="search"
    >
      <Icon name={props.icon ?? 'search'} />
      <Field
        ref={(element: HTMLInputElement) => props.inputRef?.(element)}
        expanded={props.expanded}
        // A folded field shows no results, so it has no value.
        value={props.expanded ? (view.items().at(view.current())?.id ?? null) : null}
        onValueChange={(id: string) => view.highlight(indexOf(id))}
        query={view.query()}
        onQueryChange={view.search}
        onRun={(id: string | null) => view.run(id === null ? view.current() : indexOf(id))}
        onKey={keyDown}
        results={() =>
          untrack(() => {
            const items = props.expanded ? view.items() : NO_RESULTS
            return Array.from({ length: items.length }, (_, index) => {
              const { id, label, disabled } = items.at(index)!
              return { value: id, label, disabled }
            })
          })
        }
        render={(field: JSX.InputHTMLAttributes<HTMLInputElement>) => (
          <input
            {...field}
            value={view.query()}
            disabled={props.disabled}
            aria-label={props.label}
            placeholder={props.placeholder}
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            spellcheck={false}
            class={classes(
              'min-w-0 w-0 flex-1 select-text bg-transparent font-sans text-[var(--salp-text)] outline-none placeholder:text-[var(--salp-text-dimmed)]',
              props.inputClass
            )}
            // The folded pill hides its results; the field still owns them.
            aria-controls={props.expanded ? `${view.id}-list` : undefined}
            aria-activedescendant={active() === undefined ? undefined : `${view.id}-${active()}`}
            onInput={event => view.search(event.currentTarget.value)}
            onFocus={event => props.onFocus?.(event)}
            onPointerDown={event => props.onPointerDown?.(event)}
          />
        )}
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

/** The result rows; the pointer and keys move the highlight while focus stays in the field. */
export function CommandResults<TItem extends CommandItem>(props: CommandResultsProps<TItem>) {
  const view = useCommandView()
  const items = () => view.items() as CommandResultList<TItem>
  const pool = createRowPool({
    count: () => items().length,
    rowHeight: () => ROW_HEIGHT,
    scrollTop: view.scrollTop,
    viewportHeight: () => COMMAND_RESULTS_HEIGHT,
    overscan: () => 2,
    // The field points at the highlighted row, so that one has to exist wherever the list scrolls.
    pinned: view.current
  })
  const rowOf = (event: Event) => {
    const row = (event.target as Element).closest<HTMLElement>('[role="option"]')
    return row ? Number(row.dataset.index) : -1
  }
  return (
    <PanelListFrame>
      <Show when={!items().length}>
        <Show
          when={props.error && !props.loading}
          fallback={
            <div aria-live="polite" aria-atomic="true" class={EMPTY_STATE}>
              {props.emptyContent ??
                (props.loading ? 'Loading…' : (props.emptyText ?? 'No results'))}
            </div>
          }
        >
          <div role="alert" class={EMPTY_STATE}>
            {props.error}
          </div>
        </Show>
      </Show>
      <div
        ref={view.viewport}
        id={`${view.id}-list`}
        role="listbox"
        aria-label="Results"
        aria-busy={view.loading() ? 'true' : undefined}
        class={classes('salp-command-results overflow-auto py-1.5', !items().length && 'hidden')}
        style={{ 'max-height': `${COMMAND_RESULTS_HEIGHT}px` }}
        onScroll={event => view.scrolled(event.currentTarget.scrollTop)}
        // Focus stays in the field.
        onMouseDown={event => event.preventDefault()}
        onPointerMove={event => {
          // Rows that scroll under a resting pointer aren't pointed at.
          if (event.movementX !== 0 || event.movementY !== 0) view.highlight(rowOf(event))
        }}
        onClick={event => view.run(rowOf(event))}
      >
        <div
          role="presentation"
          class="relative"
          style={{ height: `${items().length * ROW_HEIGHT}px` }}
        >
          <For each={pool.slots()}>
            {slot => (
              <CommandRow
                id={view.id}
                row={pool.rowAt(slot)}
                count={items().length}
                items={items()}
                current={view.current()}
                renderLeading={props.renderLeading}
                renderLabel={props.renderLabel}
                renderShortcut={props.renderShortcut}
              />
            )}
          </For>
        </div>
      </div>
    </PanelListFrame>
  )
}

/**
 * One reused row. Everything in it follows `row`; without one it hides and keeps what it showed.
 *
 * Its parts read `item` and not the value that `Show` hands them: Solid can run them before the
 * `Show` that removes them, and its value throws then, which stops the whole app.
 */
function CommandRow<TItem extends CommandItem>(
  props: Pick<CommandResultsProps<TItem>, 'renderLeading' | 'renderLabel' | 'renderShortcut'> & {
    id: string
    /** The result it shows, or -1. */
    row: number
    count: number
    items: CommandResultList<TItem>
    current: number
  }
) {
  const row = createMemo(() => props.row)
  const highlighted = createMemo(() => row() >= 0 && row() === props.current)
  const item = createMemo<TItem>(previous => props.items.at(row()) ?? previous!)
  return (
    <div
      id={row() < 0 ? undefined : `${props.id}-${row()}`}
      role="option"
      hidden={row() < 0}
      data-index={row()}
      aria-label={item().label}
      aria-description={item().description}
      aria-selected={highlighted() ? 'true' : 'false'}
      aria-disabled={item().disabled ? 'true' : undefined}
      aria-posinset={row() + 1}
      aria-setsize={props.count}
      data-highlighted={highlighted() ? '' : undefined}
      data-disabled={item().disabled ? '' : undefined}
      class="salp-command-item group/command absolute inset-x-1.5 flex h-12 [&[hidden]]:hidden cursor-default select-none items-center gap-3 rounded-md px-3 [contain:layout_style] hover:bg-[var(--salp-state-hover)] data-[highlighted]:bg-[var(--salp-state-selected)] data-[highlighted]:text-[var(--salp-state-text)] data-[highlighted]:shadow-[var(--salp-shadow-raised)] data-[highlighted]:hover:bg-[var(--salp-state-selected-hover)] data-[disabled]:opacity-40 [&>.salp-icon]:size-[1.125rem] [&>.salp-icon]:shrink-0 [&>.salp-icon]:text-[var(--salp-text-muted)] data-[highlighted]:[&>.salp-icon]:text-[var(--salp-state-text)]"
      style={{ top: `${row() * ROW_HEIGHT}px` }}
    >
      {props.renderLeading ? (
        props.renderLeading(item)
      ) : (
        <Show when={item().icon}>
          <span class={p.iconTile} aria-hidden="true">
            <Icon name={item().icon!} />
          </span>
        </Show>
      )}
      <span class={p.text}>
        <strong
          class={classes(
            p.label,
            'group-data-[highlighted]/command:font-semibold group-data-[highlighted]/command:text-[var(--salp-state-text)]'
          )}
        >
          {props.renderLabel ? props.renderLabel(item) : item().label}
        </strong>
        <Show when={item().description}>
          {/* Named by aria-description; the visible line isn't part of the name. */}
          <small class={p.description} aria-hidden="true">
            {item().description}
          </small>
        </Show>
      </span>
      {props.renderShortcut ? (
        props.renderShortcut(item)
      ) : (
        <Show when={item().shortcut}>
          <Kbd>{item().shortcut}</Kbd>
        </Show>
      )}
    </div>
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
