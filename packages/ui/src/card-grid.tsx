import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { createParts } from '@ui-sdk/solid/primitive'
import { cardGrid } from './card-grid.primitive'
import { ContextMenu } from './overlays/context-menu'
import type { MenuItem } from './overlays/menu-types'
import { ToolbarToggleButton } from './toolbar'
import { classes } from './classes'

const { Root, Card } = createParts(cardGrid, { root: 'div', card: 'button' })

export type CardGridLayout = 'grid' | 'list'

/**
 * Where a collection's scrolling ancestor was: its offset, and the grid's own
 * offset inside it then. Restoring keeps the viewport at the same place in
 * the grid even when content above it grew or shrank.
 */
export type CardGridScroll = { scrollTop: number; gridTop: number }

/** A toggle on each card for pointer users, such as Pin. */
export type CardGridAction = {
  icon: string
  /** The full accessible name, such as `Pin Pig`. */
  label: string
  /** 1–3 words, such as `Pin`. */
  tooltip: string
  pressed: boolean
  onPress(): void
}

export type CardGridProps<T> = {
  items: readonly T[]
  /** A stable key per item. */
  itemKey(item: T): string
  /** The card's content, such as a MediaCard. */
  children(item: T, state: { index: number; layout: CardGridLayout }): JSX.Element
  /** Each card's accessible description, such as its path. */
  itemDescription?(item: T): string | undefined
  /**
   * A card's full name as a hover hint, for content that truncates in narrow
   * cards, such as a block's identifier.
   */
  itemHint?(item: T): string | undefined
  layout?: CardGridLayout
  /** Names the collection for assistive technology. */
  ariaLabel: string
  /** Mount only rows near the viewport. Leave off for short collections. */
  virtual?: boolean
  /** The narrowest a grid card gets; columns fill the width. Defaults to 148px. */
  minCardWidth?: number
  /** Height of a grid card's content below its square media. Defaults to 100px. */
  cardTextHeight?: number
  /**
   * Move focus to this item once it is listed, such as the one the person
   * returns to. Each key is focused once; a later change of items keeps focus
   * where the person moved it.
   */
  focusKey?: string | null
  /**
   * What the collection shows, such as a kind and filter. The scrolling
   * ancestor returns to `scrollFor(key)` on mount and whenever the key
   * changes (a key without one starts at the top), and `onScrollChange`
   * hears each scroll while the key is shown.
   */
  scrollKey?: string
  scrollFor?(key: string): CardGridScroll | undefined
  onScrollChange?(key: string, scroll: CardGridScroll): void
  /**
   * A pointer shortcut on each card, shown on hover and while pressed. It
   * stays out of the tab order and the accessibility tree: offer the same
   * command in `itemMenu` for keyboard and assistive technology.
   */
  itemAction?(item: T): CardGridAction | null | undefined
  /**
   * A card's context menu: right-click, long press, Shift+F10 or the Context
   * Menu key on a card. Whether the grid has one is decided at mount; a card
   * whose groups are empty keeps the browser's menu.
   */
  itemMenu?(item: T): readonly (readonly MenuItem[])[]
  /**
   * The item in use, such as the chosen block: marked current and shown
   * selected, while `aria-selected` stays with the card the person is on.
   */
  currentKey?: string | null
  disabled?: boolean
  onActivate(item: T): void
}

const GAP = { grid: 12, list: 2 } as const
const OVERSCAN = 2
const LIST_ROW_HEIGHT = 48
/** Without a measured width or viewport (tests, hidden panes). */
const FALLBACK = { columns: 4, rows: 12, viewport: 480 }

const CARD =
  'salp-card-grid-card group/card size-full min-w-0 cursor-pointer select-none text-start outline-none transition-[background-color,border-color] duration-[var(--salp-motion-fast)] motion-reduce:transition-none disabled:cursor-default disabled:opacity-60 hover:bg-[var(--salp-state-hover)] focus-visible:bg-[var(--salp-state-focus)]'
const FRAME: Record<CardGridLayout, string> = {
  grid: 'flex flex-col gap-2 rounded-lg border border-[var(--salp-divider-color)] bg-[var(--salp-surface)] p-2 hover:border-[var(--salp-border-accented)] focus-visible:border-[var(--salp-accent)] aria-[current=true]:border-[var(--salp-accent)]/70',
  list: 'flex items-center gap-3 rounded-md px-2 py-1.5'
}
const CURRENT =
  'aria-[current=true]:bg-[var(--salp-state-selected)] aria-[current=true]:hover:bg-[var(--salp-state-selected-hover)]'

/** The nearest scrolling ancestor, which decides what is in view. */
function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if (overflow === 'auto' || overflow === 'scroll') return node
  }
  return null
}

/**
 * Cards in a responsive grid or a list with one tab stop (arrows, Home/End,
 * Page Up/Down; Enter or Space activates). Cards are laid out by measure, so a
 * virtual collection mounts only rows near its scrolling ancestor's viewport,
 * plus the focused card, and lists any number of items.
 */
export function CardGrid<T>(props: CardGridProps<T>) {
  const [width, setWidth] = createSignal(0)
  const [viewport, setViewport] = createSignal<{ top: number; height: number } | null>(null, {
    equals: (a, b) => a?.top === b?.top && a?.height === b?.height
  })
  let element: HTMLDivElement | undefined
  let scroller: HTMLElement | null = null

  const layout = () => props.layout ?? 'grid'
  const gap = () => GAP[layout()]
  const keys = createMemo(() => props.items.map(item => props.itemKey(item)))
  const indexes = createMemo(() => new Map(keys().map((key, index) => [key, index])))
  const columns = createMemo(() => {
    if (layout() === 'list') return 1
    const min = props.minCardWidth ?? 148
    const measured = width()
    return measured
      ? Math.max(1, Math.floor((measured + GAP.grid) / (min + GAP.grid)))
      : FALLBACK.columns
  })
  const columnWidth = () => {
    const measured = width()
    if (layout() === 'list') return measured
    return measured ? (measured - gap() * (columns() - 1)) / columns() : (props.minCardWidth ?? 148)
  }
  const height = () =>
    layout() === 'list'
      ? LIST_ROW_HEIGHT
      : Math.round(columnWidth() - 16 + (props.cardTextHeight ?? 100))
  const stride = () => height() + gap()
  const rows = () => Math.ceil(props.items.length / columns())
  const pageRows = () =>
    Math.max(1, Math.floor((viewport()?.height ?? FALLBACK.viewport) / stride()))
  const [focusedKey, setFocusedKey] = createSignal<string | undefined>(undefined)
  /** The card that has the focus, wherever it moves. If it is removed, its last slot. */
  const focused = createMemo<number>(
    (last = 0) =>
      indexes().get(focusedKey() ?? '') ?? Math.max(0, Math.min(last, props.items.length - 1))
  )
  const setFocused = (index: number) => {
    setFocusedKey(untrack(keys)[index])
  }

  /** Keys to mount: rows near the viewport, and the focused card. */
  const mounted = createMemo(() => {
    const count = props.items.length
    let first = 0
    let last = count
    if (props.virtual) {
      const view = viewport()
      if (!view) last = Math.min(count, FALLBACK.rows * columns())
      else {
        first = Math.max(0, Math.floor(-view.top / stride()) - OVERSCAN) * columns()
        last = Math.min(
          count,
          (Math.ceil((-view.top + view.height) / stride()) + OVERSCAN) * columns()
        )
      }
    }
    const shown = keys().slice(first, last)
    const stop = focused()
    if (stop < count && (stop < first || stop >= last)) shown.push(keys()[stop]!)
    return shown
  })

  const page = () =>
    scroller === element?.ownerDocument.documentElement ? element?.ownerDocument.defaultView : null
  const viewportTop = () => (page() ? 0 : scroller!.getBoundingClientRect().top)
  const viewportHeight = () => page()?.innerHeight ?? scroller!.clientHeight
  const measure = () => {
    if (!element) return
    // A hidden grid keeps its size, and with it its cards.
    if (element.clientWidth) setWidth(element.clientWidth)
    if (!scroller || !viewportHeight()) return
    const top = element.getBoundingClientRect().top - viewportTop()
    setViewport({ top, height: viewportHeight() })
  }
  createEffect(
    () => !!props.virtual,
    virtual => {
      if (!element) return
      scroller = scrollParent(element) ?? (virtual ? element.ownerDocument.documentElement : null)
      measure()
      const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
      resize?.observe(element)
      if (scroller) resize?.observe(scroller)
      const scrolled = () => {
        measure()
        remember()
      }
      const win = page()
      const source = win ?? scroller
      source?.addEventListener('scroll', scrolled, { passive: true })
      win?.addEventListener('resize', measure)
      return () => {
        resize?.disconnect()
        source?.removeEventListener('scroll', scrolled)
        win?.removeEventListener('resize', measure)
      }
    }
  )

  function place(index: number) {
    return {
      top: Math.floor(index / columns()) * stride(),
      left: layout() === 'list' ? 0 : (index % columns()) * (columnWidth() + gap())
    }
  }

  /** Where a card starts and ends in the grid. */
  const extentNow = (index: number) =>
    untrack(() => {
      const { top } = place(index)
      return { top, bottom: top + height() }
    })

  /** Scroll a card into the viewport; it mounts, and roving focus lands on it. */
  function reveal(index: number) {
    setFocused(index)
    if (!element || !scroller || !props.virtual) return
    const offset = element.getBoundingClientRect().top - viewportTop()
    const { top, bottom } = extentNow(index)
    if (offset + top < 0) scroller.scrollTop += offset + top - 8
    else if (offset + bottom > viewportHeight())
      scroller.scrollTop += offset + bottom - viewportHeight() + 8
    measure()
  }

  /** The scroll key whose position is shown, and a restore waiting for layout. */
  let shownKey: string | undefined
  let restoring: { target: CardGridScroll | undefined } | null = null
  let requestedFocus: string | null = null
  let focusPending = false

  const position = (): CardGridScroll | null => {
    if (!element || !scroller) return null
    const gridTop = element.getBoundingClientRect().top - viewportTop() + scroller.scrollTop
    return { scrollTop: scroller.scrollTop, gridTop }
  }
  const remember = () => {
    const key = untrack(() => props.scrollKey)
    if (restoring || key === undefined) return
    const current = position()
    if (current) props.onScrollChange?.(key, current)
  }

  // Once laid out: restore the shown key's scroll, then focus a requested card.
  createEffect(
    () => ({
      width: width(),
      size: rows() * stride(),
      keys: keys(),
      scrollKey: props.scrollKey,
      focusKey: props.focusKey ?? null
    }),
    ({ width: measured, keys: list, scrollKey, focusKey }) => {
      if (scrollKey !== shownKey) {
        restoring = scrollKey === undefined ? null : { target: props.scrollFor?.(scrollKey) }
        shownKey = scrollKey
      }
      if (focusKey !== requestedFocus) {
        requestedFocus = focusKey
        focusPending = !!focusKey
      }
      if (!element) return
      // Wait for the first measure, so rows have their real height.
      if (!measured && element.clientWidth) return
      if (restoring && scroller) {
        const { target } = restoring
        const gridTop = position()!.gridTop
        scroller.scrollTop =
          !target || target.scrollTop <= 0
            ? 0
            : Math.max(0, target.scrollTop + gridTop - target.gridTop)
      }
      restoring = null
      measure()
      if (!focusPending || !focusKey) return
      const index = list.indexOf(focusKey)
      if (index < 0) return
      focusPending = false
      reveal(index)
      queueMicrotask(() =>
        element
          ?.querySelector<HTMLElement>(`[data-index="${index}"]`)
          ?.focus({ preventScroll: true })
      )
    }
  )

  // A card that moves among the others loses the focus: give it back.
  createEffect(
    () => {
      void mounted()
      const active = element?.ownerDocument.activeElement
      return { card: element?.contains(active!) ? (active as HTMLElement) : null }
    },
    ({ card }) => {
      if (card?.isConnected && card.ownerDocument.activeElement === card.ownerDocument.body)
        card.focus({ preventScroll: true })
    }
  )

  const [menuKey, setMenuKey] = createSignal<string | null>(null)
  const menuTarget = () => {
    const key = menuKey()
    return key === null ? -1 : (indexes().get(key) ?? -1)
  }
  const [menuOpen, setMenuOpen] = createSignal(false)
  // Keep the target mounted as it moves. If removed, focus stays at its last slot.
  createEffect(menuTarget, index => {
    if (index >= 0) setFocused(index)
    else setMenuOpen(false)
  })
  const menuGroups = createMemo(() => {
    const item = props.items[menuTarget()]
    return item === undefined || !props.itemMenu ? [] : props.itemMenu(item)
  })
  const cardAt = (index: number) =>
    element?.querySelector<HTMLElement>(`[role="option"][data-index="${index}"]`) ?? undefined
  /** A card's context menu at the card, as a right-click there would. */
  function openMenuAt(card: HTMLElement) {
    const rect = card.getBoundingClientRect()
    card.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + Math.min(24, rect.width / 2),
        clientY: rect.top + Math.min(24, rect.height / 2),
        button: 2
      })
    )
  }

  const grid = (
    <Root
      ref={(value: HTMLDivElement) => {
        element = value
        if (untrack(() => props.itemMenu))
          value.addEventListener(
            'contextmenu',
            event => {
              const card = (event.target as Element | null)?.closest<HTMLElement>(
                '[role="option"][data-index]'
              )
              const index = Number(card?.dataset.index)
              const item = untrack(() => props.items[index])
              // Outside a card, on a disabled grid or a card without commands, the browser's own menu stays.
              if (
                !card ||
                !value.contains(card) ||
                item === undefined ||
                untrack(() => props.disabled) ||
                !untrack(() => props.itemMenu?.(item) ?? []).some(group => group.length)
              ) {
                event.stopPropagation()
                return
              }
              setMenuKey(untrack(() => props.itemKey(item)))
            },
            true
          )
      }}
      keys={keys()}
      columns={columns()}
      pageRows={pageRows()}
      onReveal={reveal}
      onActivate={(key: string) => {
        const index = keys().indexOf(key)
        if (index >= 0 && !props.disabled) props.onActivate(props.items[index]!)
      }}
      aria-label={props.ariaLabel}
      aria-orientation={layout() === 'list' ? 'vertical' : undefined}
      data-layout={layout()}
      class="salp-card-grid relative w-full"
      style={{ height: `${Math.max(0, rows() * stride() - gap())}px` }}
    >
      <For each={mounted()}>
        {key => {
          // The last known one, while a removed card leaves.
          const index = createMemo<number>((last = 0) => indexes().get(key) ?? last)
          // The content of a card stays while its item does, wherever the card moves.
          const item = createMemo<T>(before => props.items[indexes().get(key) ?? -1] ?? before!)
          const state = {
            get index() {
              return index()
            },
            get layout() {
              return layout()
            }
          }
          return (
            <div
              class="salp-hover-scope absolute"
              style={{
                top: `${place(index()).top}px`,
                left: `${place(index()).left}px`,
                width: layout() === 'list' ? '100%' : `${columnWidth()}px`,
                height: `${height()}px`
              }}
            >
              <Card
                type="button"
                value={key}
                index={index()}
                count={props.items.length}
                disabled={props.disabled}
                aria-description={props.itemDescription?.(item())}
                title={props.itemHint?.(item())}
                aria-current={
                  props.currentKey != null && key === props.currentKey ? 'true' : undefined
                }
                class={classes(CARD, FRAME[layout()], CURRENT)}
                onFocus={() => setFocusedKey(key)}
                onKeyDown={(event: KeyboardEvent) => {
                  if (!props.itemMenu) return
                  if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
                    event.preventDefault()
                    event.stopPropagation()
                    openMenuAt(event.currentTarget as HTMLElement)
                  }
                }}
              >
                {props.children(item(), state)}
              </Card>
              <Show when={props.itemAction?.(item())}>
                {action => (
                  <div
                    class={classes(
                      'salp-card-grid-action absolute',
                      layout() === 'grid' ? 'end-3 top-3' : 'end-8 top-1/2 -translate-y-1/2',
                      // Shown on hover or focus; always where nothing hovers, such as on touch.
                      !action().pressed && 'salp-hover-actions'
                    )}
                    data-slot="card-action"
                    // A pointer shortcut only: it never takes focus, which stays on the
                    // card. Keyboard and assistive technology use the card's menu.
                    onPointerDown={event => event.preventDefault()}
                  >
                    <ToolbarToggleButton
                      icon={action().icon}
                      label={action().label}
                      tooltip={action().tooltip}
                      size="xs"
                      variant="soft"
                      pressed={action().pressed}
                      disabled={props.disabled}
                      tabindex={-1}
                      aria-hidden="true"
                      onPressedChange={() => action().onPress()}
                    />
                  </div>
                )}
              </Show>
            </div>
          )
        }}
      </For>
    </Root>
  )
  if (!untrack(() => props.itemMenu)) return grid
  return (
    <ContextMenu
      ariaLabel={`${props.ariaLabel} actions`}
      groups={menuGroups()}
      open={menuOpen()}
      onOpenChange={setMenuOpen}
      onAfterClose={() => {
        if (menuOpen()) return
        const index = focused()
        if (cardAt(index) === element?.ownerDocument.activeElement) reveal(index)
        setMenuKey(null)
      }}
      disabled={props.disabled}
      triggerTabIndex={-1}
      triggerClass="block w-full"
      returnFocus={() => cardAt(untrack(focused))}
    >
      {grid}
    </ContextMenu>
  )
}
