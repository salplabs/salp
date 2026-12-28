import { createEffect, For, onSettled, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Button, Icon, type Tone } from './primitives'
import { ToolbarButton } from './toolbar'
import {
  createToaster,
  Toast as UiToast,
  ToastDescription,
  ToastRegion,
  ToastTitle,
  type ToastType
} from '@ui-sdk/solid/toast'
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
export type ToastViewportProps<TId extends ToastId = ToastId> = {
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
  'salp-toast relative flex items-start gap-3 overflow-hidden rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] p-4 font-sans text-sm leading-5 text-[var(--salp-text)] shadow-[var(--salp-shadow-overlay)] select-none [--salp-color:var(--salp-text-muted)] data-[tone=primary]:[--salp-color:var(--salp-accent)] data-[tone=info]:[--salp-color:var(--salp-info)] data-[tone=success]:[--salp-color:var(--salp-success)] data-[tone=warning]:[--salp-color:var(--salp-warning)] data-[tone=danger]:[--salp-color:var(--salp-danger)] [translate:var(--toast-swipe-x,0px)_var(--toast-swipe-y,0px)] transition-[opacity,translate] duration-[var(--salp-motion-slow)] ease-[var(--salp-ease-out)] data-[starting-style]:[translate:0_0.75rem] data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 data-[ending-style]:duration-[var(--salp-motion-fast)] data-[swiping]:transition-none motion-reduce:transition-none data-[ending-style]:pointer-events-none'

const typeFor = (tone: Tone = 'default'): ToastType =>
  tone === 'danger'
    ? 'error'
    : tone === 'success' || tone === 'warning' || tone === 'info'
      ? tone
      : 'default'

function ToastItem<TId extends ToastId>(
  props: Omit<ToastViewportProps<TId>, 'items' | 'class'> & {
    item: ToastView<TId>
    leaving: boolean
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
  // A leaving toast no longer holds its owner's timer.
  createEffect(
    () => props.leaving,
    leaving => {
      if (leaving) for (const reason of [...paused]) resume(reason)
    }
  )
  return (
    <UiToast
      class={toastStyle}
      data-tone={props.item.tone ?? 'default'}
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
        <ToastTitle class="font-semibold text-[var(--salp-text-highlighted)]">
          {props.item.title}
        </ToastTitle>
        <Show when={props.item.description}>
          <ToastDescription class="mt-1 text-ui leading-5 text-[var(--salp-text-muted)]">
            {props.item.description}
          </ToastDescription>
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
    </UiToast>
  )
}

/**
 * Controlled notifications on ui-sdk's toast region, which announces them, keeps a removed toast
 * until it has animated out, and dismisses with Escape or a swipe. Updates, callbacks and expiry
 * stay with the owner: every toast waits for it, and a dismissal is a request to it.
 */
export function ToastViewport<TId extends ToastId>(props: ToastViewportProps<TId>) {
  const toaster = createToaster<JSX.Element>()
  let shown = new Set<string>()
  createEffect(
    // A host store may reconcile its array in place; reading every field follows each update.
    () =>
      props.items.map(item => ({
        ...item,
        actions: item.actions?.map(action => ({ ...action }))
      })),
    items => {
      const next = new Set<string>()
      for (const item of items) {
        const id = `${typeof item.id}:${item.id}`
        next.add(id)
        const options = {
          id,
          title: item.title,
          description: item.description,
          type: typeFor(item.tone),
          priority: item.tone === 'danger' ? ('assertive' as const) : ('polite' as const),
          duration: Number.POSITIVE_INFINITY,
          data: item,
          onDismiss: (details: { reason: string; cancel(): void }) => {
            if (details.reason === 'imperative') return
            details.cancel()
            untrack(() => props.onDismiss(item.id))
          }
        }
        if (!toaster.update(id, options)) toaster(options)
      }
      for (const id of shown) if (!next.has(id)) toaster.dismiss(id)
      shown = next
    }
  )
  onSettled(() => () => toaster.dismiss())
  return (
    <ToastRegion
      toaster={toaster}
      side="bottom"
      align="end"
      expanded
      maxVisible={Number.POSITIVE_INFINITY}
      // F6 pauses the debugger.
      shortcut={null}
      aria-label="Notifications"
      class={classes(
        'salp-toasts fixed inset-auto end-6 bottom-10 z-150 m-0 w-[min(23rem,calc(100vw-3rem))] overflow-visible border-0 bg-transparent p-0 [&>ol]:m-0 [&>ol]:flex [&>ol]:list-none [&>ol]:flex-col-reverse [&>ol]:gap-3 [&>ol]:p-0',
        props.class
      )}
    >
      {(toast, item) => (
        <ToastItem
          item={toast.data as ToastView<TId>}
          leaving={item.leaving}
          onDismiss={props.onDismiss}
          onAction={props.onAction}
          onPause={props.onPause}
          onResume={props.onResume}
        />
      )}
    </ToastRegion>
  )
}
