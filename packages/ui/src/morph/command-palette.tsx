import { createEffect, createMemo, createSignal, onSettled, Show, untrack } from 'solid-js'
import { Portal, type JSX } from '@solidjs/web'
import {
  CommandFilters,
  CommandFooter,
  CommandResults,
  CommandRoot,
  CommandSearchField,
  type CommandItem,
  type CommandPaletteProps,
  type CommandResultList
} from '../command-palette'
import { Kbd } from '../primitives'
import { closeTooltips } from '../overlays/tooltip'
import { useOverlayMount } from '../overlay-mount'
import { MorphSurface, type MorphPhase } from './surface'
import { classes } from '../classes'

export type MorphCommandPaletteProps<TItem extends CommandItem = CommandItem> = Omit<
  CommandPaletteProps<TItem>,
  'class'
> & {
  /** Accessible name of the collapsed search field. */
  pillLabel: string
  pillPlaceholder?: string
  /** Keyboard hint shown inside the pill, for example ['⌘', 'P']. */
  shortcuts?: readonly string[]
  disabled?: boolean
  /** Expanded palette width in pixels; the pill takes the anchor's width. */
  width?: number
  /** Sizes the in-flow anchor that the pill occupies. */
  class?: JSX.ClassValue
  surfaceClass?: JSX.ClassValue
}

const PILL_HEIGHT = 30
const NO_ITEMS: readonly never[] = []
// The pill's collapsed fill matches title bar chrome; the expanded surface keeps its floating frame.
const PILL =
  'pointer-events-auto [&:not([data-expanded])]:border-transparent [&:not([data-expanded])]:bg-[color-mix(in_oklab,var(--salp-island,var(--salp-surface-elevated))_65%,transparent)] [&:not([data-expanded])]:shadow-none [&:not([data-expanded]):hover]:bg-[var(--salp-state-hover)] [&:not([data-expanded]):has(input:focus-visible)]:shadow-[0_0_0_2px_var(--salp-accent)]'
const FOCUSABLE =
  'input:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'

/**
 * A title bar search pill whose field becomes the palette's combobox. The same
 * input node carries focus, caret and text through the morph; results stay
 * painted while the surface folds back into its pill.
 */
export function MorphCommandPalette<TItem extends CommandItem>(
  props: MorphCommandPaletteProps<TItem>
) {
  const mount = useOverlayMount()
  const [anchor, setAnchor] = createSignal<HTMLDivElement>()
  const [rect, setRect] = createSignal({ top: 0, center: 0, width: 0 })
  const [phase, setPhase] = createSignal<MorphPhase>('collapsed')
  let input: HTMLInputElement | undefined
  let layer: HTMLDivElement | undefined
  let returnFocus: HTMLElement | null = null
  let lastItems: CommandResultList<TItem> = NO_ITEMS
  let lastQuery = ''
  let disposed = false
  // Hosts empty their results the moment a palette closes; the folding panel keeps its last frame.
  // The folded pill has no results, so its field points at none.
  const items = createMemo(() => {
    if (props.open) lastItems = props.items
    return props.open ? props.items : phase() === 'collapsed' ? NO_ITEMS : lastItems
  })
  const query = createMemo(() => {
    if (props.open) lastQuery = props.query
    return props.open ? props.query : phase() === 'collapsed' ? '' : lastQuery
  })
  const active = () => props.open || phase() !== 'collapsed'
  const compact = () => rect().width > 0 && rect().width < 96
  const measure = () => {
    const element = untrack(anchor)
    if (!element || disposed) return
    const bounds = element.getBoundingClientRect()
    const next = {
      top: Math.round(bounds.top + (bounds.height - PILL_HEIGHT) / 2),
      center: bounds.left + bounds.width / 2,
      width: Math.round(bounds.width)
    }
    const previous = untrack(rect)
    if (
      next.top !== previous.top ||
      Math.abs(next.center - previous.center) > 0.5 ||
      next.width !== previous.width
    )
      setRect(next)
  }
  onSettled(() => {
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined
    const element = untrack(anchor)
    if (element && observer) observer.observe(element)
    // The observer reports the first size after layout and before paint; reading it here would
    // force a layout of the half-built page.
    else measure()
    window.addEventListener('resize', measure)
    return () => {
      disposed = true
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  })
  const open = () =>
    untrack(() => {
      if (!props.open && !props.disabled) props.onOpenChange(true)
    })
  let settledOpen = false
  createEffect(
    () => props.open,
    next => {
      // Only transitions move focus or release follow-up work; mounting closed does neither.
      if (next === settledOpen) return
      settledOpen = next
      if (next) {
        // Hints live in the top layer, above this z-stacked palette; their triggers are now covered.
        closeTooltips()
        const current = document.activeElement
        if (
          current instanceof HTMLElement &&
          current !== document.body &&
          current !== input &&
          !layer?.contains(current)
        )
          returnFocus = current
        // A palette that is open on mount focuses its field once the pill exists.
        if (input && current !== input) input.focus({ preventScroll: true })
        return
      }
      // Release focus before follow-up work, matching Dialog's after-close contract.
      if (layer?.contains(document.activeElement)) {
        const target = returnFocus
        if (target?.isConnected) target.focus({ preventScroll: true })
        else input?.blur()
      }
      returnFocus = null
      queueMicrotask(() => {
        if (!disposed) untrack(() => props.onAfterClose)?.()
      })
    }
  )
  const keydown: JSX.EventHandler<HTMLDivElement, KeyboardEvent> = event =>
    untrack(() => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.key === 'Escape') {
        if (props.open) {
          event.preventDefault()
          props.onOpenChange(false)
        } else if (document.activeElement === input) {
          event.preventDefault()
          input?.blur()
        }
        return
      }
      if (event.key !== 'Tab' || !props.open || !layer) return
      const focusable = [...layer.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        element => !element.closest('[inert]')
      )
      if (!focusable.length) return
      const index = focusable.indexOf(document.activeElement as HTMLElement)
      const next = event.shiftKey
        ? index <= 0
          ? focusable.length - 1
          : index - 1
        : (index + 1) % focusable.length
      event.preventDefault()
      focusable[next]!.focus()
    })
  // Built under CommandRoot, which owns the field's combobox state.
  const header = () => (
    <div
      class="flex h-7 min-w-0 cursor-text items-center"
      onPointerDown={event => {
        // The icon and hints belong to the field's hit area.
        if (event.target !== input && !props.disabled) {
          event.preventDefault()
          input?.focus({ preventScroll: true })
        }
      }}
    >
      <CommandSearchField
        disabled={props.disabled}
        expanded={props.open}
        label={props.open ? (props.title ?? 'Commands') : props.pillLabel}
        placeholder={
          props.open
            ? (props.placeholder ?? 'Type a command…')
            : (props.pillPlaceholder ?? props.placeholder ?? 'Search…')
        }
        icon={props.open ? props.searchIcon : 'search'}
        loading={props.loading}
        inputRef={element => {
          input = element
          props.inputRef?.(element)
          if (untrack(() => props.open))
            queueMicrotask(() => {
              if (!disposed && element.isConnected && document.activeElement !== element)
                element.focus({ preventScroll: true })
            })
        }}
        onFocus={() => open()}
        class={classes(
          'h-full min-w-0 flex-1 [&>.salp-icon]:size-3.5 [&>.salp-icon]:shrink-0',
          compact() && !active() ? 'justify-center gap-0 px-0' : 'gap-2 ps-[9px] pe-2'
        )}
        inputClass={classes('text-ui leading-5 disabled:cursor-default', {
          'w-0! flex-none opacity-0': compact() && !active()
        })}
        trailing={
          <Show when={props.shortcuts?.length && !compact() && !active()}>
            <span aria-hidden="true" class="flex shrink-0 items-center gap-0.5">
              <Kbd size="xs" keys={props.shortcuts} />
            </span>
          </Show>
        }
      />
    </div>
  )
  return (
    <>
      <div
        ref={setAnchor}
        class={classes('salp-morph-command-anchor min-w-0', props.class)}
        style={{ height: `${PILL_HEIGHT}px` }}
        data-open={props.open ? '' : undefined}
      />
      <Portal mount={mount()}>
        {/* A full-window layer costs time in every frame of the app, so it only exists while it shows. */}
        <Show when={active()}>
          <div
            aria-hidden="true"
            class={classes(
              'salp-morph-command-backdrop fixed inset-0 z-[100] bg-black/30 backdrop-blur-[2px] transition-opacity duration-[var(--salp-motion-normal)] starting:opacity-0 motion-reduce:transition-none',
              !props.open && 'pointer-events-none opacity-0'
            )}
            onPointerDown={event => {
              event.preventDefault()
              props.onOpenChange(false)
            }}
          />
        </Show>
        <div
          ref={element => {
            layer = element
          }}
          class={classes(
            'salp-morph-command-layer pointer-events-none fixed select-none',
            active() ? 'z-[101]' : 'z-20',
            // It has no place before the first measurement, and would jump there.
            !rect().width && 'opacity-0'
          )}
          style={{
            top: `${rect().top}px`,
            left: `${rect().center}px`,
            transform: 'translateX(-50%)'
          }}
          role={props.open ? 'dialog' : undefined}
          aria-modal={props.open ? 'true' : undefined}
          aria-label={props.open ? (props.title ?? 'Commands') : undefined}
          onKeyDown={keydown}
        >
          <CommandRoot
            open={props.open}
            onOpenChange={props.onOpenChange}
            query={query()}
            onQueryChange={value => {
              if (props.disabled) return
              if (!props.open) open()
              props.onQueryChange(value)
            }}
            items={items()}
            onSelect={props.onSelect}
            closeOnSelect={props.closeOnSelect}
            loading={props.loading}
            class="contents"
          >
            <MorphSurface
              expanded={props.open && !props.disabled}
              keepPanel
              ready={rect().width > 0}
              anchor="top-center"
              origin="top-center"
              width={props.width ?? 640}
              collapsedWidth={rect().width || undefined}
              maxHeight={`calc(100dvh - ${rect().top}px - 1rem)`}
              header={header()}
              class={classes(PILL, props.surfaceClass)}
              onPhaseChange={setPhase}
            >
              <div class="flex min-h-0 flex-col border-t border-[var(--salp-divider-color)]">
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
                  count={items().length}
                  error={props.error}
                  footer={props.footer}
                  selectLabel={props.selectLabel}
                />
              </div>
            </MorphSurface>
          </CommandRoot>
        </div>
      </Portal>
    </>
  )
}
