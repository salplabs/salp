import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Button } from './button'
import { Icon } from './icon'
import { type Tone } from './appearance'
import { ToolbarButton } from './toolbar'
import { announce } from './announce'
import { bindPersistentLayer } from './layer'
import { motionTokens, prefersReducedMotion } from './motion'
import { classes } from './classes'

export type ToastId = string | number
export type ToastPauseReason = 'pointer' | 'focus'
export type ToastAction = {
  id: string
  label: string
  icon?: string
  disabled?: boolean
  loading?: boolean
}
export type ToastView<TId extends ToastId = ToastId> = {
  id: TId
  title: string
  description?: string
  tone?: Tone
  icon?: string
  /** Informational only. The canonical owner controls expiry. */
  duration?: number
  /** Remaining timeout as a percentage, supplied by the canonical owner. */
  progress?: number
  actions?: readonly ToastAction[]
}
type ToastViewportProps<TId extends ToastId = ToastId> = {
  items: readonly ToastView<TId>[]
  onDismiss(id: TId): void
  onAction?(id: TId, actionId: string): void
  onPause?(id: TId, reason: ToastPauseReason): void
  onResume?(id: TId, reason: ToastPauseReason): void
  class?: JSX.ClassValue
}

const iconFor = (tone: Tone = 'default') =>
  ({
    success: 'circle-check',
    warning: 'triangle-alert',
    danger: 'circle-alert',
    default: 'info',
    primary: 'info',
    info: 'info'
  })[tone]
const toastStyle =
  'salp-toast relative flex items-start gap-3 overflow-hidden rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] p-4 font-sans text-sm leading-5 text-[var(--salp-text)] shadow-[var(--salp-shadow-overlay)] select-none [--salp-color:var(--salp-text-muted)] data-[tone=primary]:[--salp-color:var(--salp-accent)] data-[tone=info]:[--salp-color:var(--salp-info)] data-[tone=success]:[--salp-color:var(--salp-success)] data-[tone=warning]:[--salp-color:var(--salp-warning)] data-[tone=danger]:[--salp-color:var(--salp-danger)] [translate:var(--toast-swipe-x,0px)_var(--toast-swipe-y,0px)] transition-[opacity,translate] duration-[var(--salp-motion-slow)] ease-[var(--salp-ease-out)] starting:[translate:0_0.75rem] starting:opacity-0 data-[leaving]:opacity-0 data-[leaving]:duration-[var(--salp-motion-fast)] data-[swiping]:transition-none motion-reduce:transition-none data-[leaving]:pointer-events-none'

const typeFor = (tone: Tone = 'default') =>
  tone === 'danger'
    ? 'error'
    : tone === 'success' || tone === 'warning' || tone === 'info'
      ? tone
      : 'default'
/** How far a toast has to be dragged aside to dismiss it, in pixels. */
const SWIPE = 72

function ToastItem<TId extends ToastId>(
  props: Omit<ToastViewportProps<TId>, 'items' | 'class'> & {
    item: ToastView<TId>
    leaving: boolean
    onLeft(): void
  }
) {
  const paused = new Set<ToastPauseReason>()
  const pause = (reason: ToastPauseReason) =>
    untrack(() => {
      if (paused.has(reason)) return
      paused.add(reason)
      props.onPause?.(props.item.id, reason)
    })
  const resume = (reason: ToastPauseReason) =>
    untrack(() => {
      if (!paused.delete(reason)) return
      props.onResume?.(props.item.id, reason)
    })
  const run = (id: string) =>
    untrack(() => {
      const action = props.item.actions?.find(candidate => candidate.id === id)
      if (action && !action.disabled && !action.loading) props.onAction?.(props.item.id, action.id)
    })
  const progress = () =>
    Number.isFinite(props.item.progress) ? Math.min(100, Math.max(0, props.item.progress!)) : 0
  onSettled(() => () => {
    for (const reason of paused) resume(reason)
  })
  // A leaving toast no longer holds its owner's timer. The progress of another one makes all rows
  // again, which must not start this one's exit over.
  createEffect(
    createMemo(() => props.leaving),
    leaving => {
      if (!leaving) return
      for (const reason of [...paused]) resume(reason)
      const timer = setTimeout(() => untrack(() => props.onLeft()), motionTokens.fast)
      return () => clearTimeout(timer)
    }
  )
  const [swipe, setSwipe] = createSignal<number>()
  let swipeStart = 0
  const endSwipe = () => {
    const distance = Math.abs(swipe() ?? 0)
    setSwipe(undefined)
    if (distance > SWIPE) props.onDismiss(props.item.id)
  }
  return (
    <li
      tabindex="0"
      class={toastStyle}
      data-slot="toast"
      data-type={typeFor(props.item.tone)}
      data-tone={props.item.tone ?? 'default'}
      data-leaving={props.leaving ? '' : undefined}
      data-swiping={swipe() === undefined ? undefined : ''}
      style={{ '--toast-swipe-x': `${swipe() ?? 0}px` }}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        event.stopPropagation()
        props.onDismiss(props.item.id)
      }}
      onPointerDown={event => {
        if (event.button !== 0 || (event.target as Element).closest('button')) return
        event.currentTarget.setPointerCapture?.(event.pointerId)
        swipeStart = event.clientX
        setSwipe(0)
      }}
      onPointerMove={event => {
        if (swipe() !== undefined) setSwipe(event.clientX - swipeStart)
      }}
      onPointerUp={endSwipe}
      onPointerCancel={() => setSwipe(undefined)}
      onPointerEnter={() => pause('pointer')}
      onPointerLeave={() => resume('pointer')}
      onFocusIn={() => pause('focus')}
      onFocusOut={(event: FocusEvent & { currentTarget: HTMLElement }) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        )
          resume('focus')
      }}
    >
      <Icon
        name={props.item.icon ?? iconFor(props.item.tone)}
        class="salp-toast-icon shrink-0 text-[var(--salp-color)]"
        size={20}
      />
      <div class="salp-toast-content min-w-0 flex-1">
        <div data-slot="toast-title" class="font-semibold text-[var(--salp-text-highlighted)]">
          {props.item.title}
        </div>
        <Show when={props.item.description}>
          <div
            data-slot="toast-description"
            class="mt-1 text-ui leading-5 text-[var(--salp-text-muted)]"
          >
            {props.item.description}
          </div>
        </Show>
        <Show when={props.item.actions?.length}>
          <div class="mt-2 flex flex-wrap gap-1.5">
            <For each={props.item.actions ?? []} keyed={action => action.id}>
              {action => (
                <Button
                  label={action().label}
                  icon={action().icon}
                  disabled={action().disabled}
                  loading={action().loading}
                  size="xs"
                  variant="outline"
                  onClick={() => run(action().id)}
                />
              )}
            </For>
          </div>
        </Show>
      </div>
      <ToolbarButton
        icon="x"
        variant="ghost"
        size="xs"
        label={`Dismiss ${props.item.title}`}
        class="salp-toast-close -me-1 -mt-1"
        onClick={() => props.onDismiss(props.item.id)}
      />
      <Show when={props.item.progress !== undefined}>
        <div
          role="progressbar"
          aria-label="Notification timeout"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress()}
          class="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-[var(--salp-border)]"
        >
          <span
            class="block h-full bg-[var(--salp-color)] transition-[width] duration-[var(--salp-motion-normal)] ease-[var(--salp-ease)] motion-reduce:transition-none"
            style={{ width: `${progress()}%` }}
          />
        </div>
      </Show>
    </li>
  )
}

type Row<TId extends ToastId> = { key: string; item: ToastView<TId>; leaving: boolean }

/** The owner's toasts, and in their old places those it removed that are still on their way out. */
function toastRows<TId extends ToastId>(
  items: readonly ToastView<TId>[],
  previous: readonly Row<TId>[]
) {
  const rows = items.map(item => ({ key: `${typeof item.id}:${item.id}`, item, leaving: false }))
  if (prefersReducedMotion()) return rows
  const live = new Set(rows.map(row => row.key))
  previous.forEach((row, index) => {
    if (!live.has(row.key)) rows.splice(index, 0, { ...row, leaving: true })
  })
  return rows
}

/**
 * Controlled notifications. Updates, callbacks and expiry stay with the owner: every toast waits
 * for it, and a dismissal is a request to it. The region is in the browser's top layer, and only
 * while it has toasts.
 */
export function ToastViewport<TId extends ToastId>(props: ToastViewportProps<TId>) {
  const [rows, setRows] = createSignal<readonly Row<TId>[]>(previous =>
    toastRows(props.items, previous ?? [])
  )
  let region!: HTMLElement
  let focusedBefore: EventTarget | null = null
  /** The next key belongs to whoever had the focus before the toast. */
  const dismiss = (id: TId) => {
    props.onDismiss(id)
    const target = focusedBefore
    focusedBefore = null
    if (region.contains(document.activeElement) && target instanceof HTMLElement) target.focus()
  }
  let shown = new Set<string>()
  createEffect(rows, rows => {
    const added = rows.filter(row => !shown.has(row.key))
    shown = new Set(rows.map(row => row.key))
    // Showing it again also puts it above a dialog that opened since.
    if ((added.length || !rows.length) && region.matches(':popover-open')) region.hidePopover()
    if (added.length) region.showPopover()
    untrack(() => {
      for (const { item } of added)
        announce([item.title, item.description].filter(Boolean).join('. '), {
          priority: item.tone === 'danger' ? 'assertive' : 'polite'
        })
    })
  })
  // Without toasts, a menu or dialog that opens has nothing to do for them.
  createEffect(
    createMemo(() => rows().length > 0),
    hasToasts => (hasToasts ? bindPersistentLayer(region) : undefined)
  )
  return (
    <section
      ref={element => {
        region = element
      }}
      popover="manual"
      aria-label="Notifications"
      class={classes(
        'salp-toasts fixed inset-auto end-6 bottom-10 z-150 m-0 w-[min(23rem,calc(100vw-3rem))] overflow-visible border-0 bg-transparent p-0',
        props.class
      )}
      onFocusIn={event => {
        const { relatedTarget } = event
        if (!region.contains(relatedTarget as Node | null)) focusedBefore = relatedTarget
      }}
    >
      <ol class="m-0 flex list-none flex-col-reverse gap-3 p-0">
        <For each={rows()} keyed={row => row.key}>
          {row => (
            <ToastItem
              item={row().item}
              leaving={row().leaving}
              onLeft={() => setRows(rows => rows.filter(({ key }) => key !== row().key))}
              onDismiss={dismiss}
              onAction={props.onAction}
              onPause={props.onPause}
              onResume={props.onResume}
            />
          )}
        </For>
      </ol>
    </section>
  )
}
