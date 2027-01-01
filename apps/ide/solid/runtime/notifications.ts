import type { ToastAction, ToastApi, ToastId, ToastPauseReason, ToastView } from '@salplabs/ui'
import {
  createEffect,
  createMemo,
  createSignal,
  mapArray,
  onCleanup,
  untrack
} from '@solidjs/signals'

import type { Toast, useToast } from '~/composables/useToast'
import { createToastTimers } from './toastTimers'

type CanonicalToasts = ReturnType<typeof useToast>
function toastTone(
  color: unknown
): 'danger' | 'default' | 'primary' | 'success' | 'warning' | 'info' {
  if (color === 'error') return 'danger'
  return color === 'primary' || color === 'success' || color === 'warning' || color === 'info'
    ? color
    : 'default'
}

/** Borrow the existing queue, including updates/actions; only its presentation moves to Solid. */
export function createNotifications(toast: CanonicalToasts, reportError: (cause: unknown) => void) {
  const [tick, setTick] = createSignal(0)
  let active = true
  let nextId = 0
  const toastIds = new Map<ToastId, string>()
  const current = (id: string | number) =>
    active ? toast.snapshot().find(item => item.id === id && item.open !== false) : undefined
  const close = (id: string | number) => {
    if (!current(id)) return
    toast.remove(id)
  }
  const timers = createToastTimers(close, () => {
    setTick(previous => previous + 1)
  })
  const versions = new Map<string | number, string>()
  /** Moves the progress of the notifications that time out; an idle app wakes for nothing. */
  let interval: ReturnType<typeof setInterval> | undefined
  createEffect(
    () =>
      toast.toasts().map(item => ({
        id: item.id,
        duration: item.duration,
        open: item.open,
        progress: item.progress,
        title: item.title,
        description: item.description,
        duplicate: item._duplicate
      })),
    items => {
      for (const id of versions.keys())
        if (!items.some(item => item.id === id && item.open !== false)) {
          versions.delete(id)
          timers.delete(id)
          for (const [native, key] of toastIds) if (key === id) toastIds.delete(native)
        }
      for (const item of items) {
        if (item.open === false) continue
        const signature = JSON.stringify([
          item.duration,
          item.title,
          item.description,
          item.duplicate
        ])
        if (versions.get(item.id) !== signature) {
          versions.set(item.id, signature)
          timers.set(item.id, item.duration ?? 5000)
        }
      }
      const moves = items.some(
        item => item.open !== false && item.duration !== 0 && item.progress !== false
      )
      if (!moves) {
        clearInterval(interval)
        interval = undefined
      } else interval ??= setInterval(() => setTick(previous => previous + 1), 200)
      setTick(previous => previous + 1)
    }
  )
  onCleanup(() => {
    active = false
    clearInterval(interval)
    timers.dispose()
    versions.clear()
    toastIds.clear()
  })
  const liveToast = (item: () => Toast): ToastView => {
    const id = untrack(item).id
    const actions = createMemo<ToastView['actions']>(() => {
      const actions: ToastAction[] = (item().actions ?? []).map((action, index) => ({
        id: `${index}:${action.label ?? 'Action'}`,
        label: String(action.label ?? 'Action'),
        icon: typeof action.icon === 'string' ? action.icon : undefined,
        disabled: action.disabled,
        loading: action.loading
      }))
      if (item().onClick) actions.push({ id: '__open', label: 'Open' })
      return actions
    })
    return {
      id,
      get title() {
        const { title } = item()
        return typeof title === 'string' ? title : 'Notification'
      },
      get description() {
        const { description } = item()
        return typeof description === 'string' ? description : undefined
      },
      get tone() {
        return toastTone(item().color)
      },
      get icon() {
        const { icon } = item()
        return typeof icon === 'string' ? icon : undefined
      },
      get duration() {
        return item().duration
      },
      get progress() {
        if (item().progress === false) return undefined
        tick()
        return timers.progress(id)
      },
      get actions() {
        return actions()
      }
    }
  }
  const items = mapArray(() => toast.toasts().filter(item => item.open !== false), liveToast, {
    keyed: item => item.id
  })
  return {
    items,
    add(input: Parameters<ToastApi['add']>[0]) {
      const id = ++nextId
      if (!active) return id
      const key = `solid:${id}`
      toastIds.set(id, key)
      toast.add({
        ...input,
        id: key,
        color: input.tone === 'danger' ? 'error' : input.tone === 'default' ? 'neutral' : input.tone
      })
      return id
    },
    dismiss(id: ToastId) {
      const key = toastIds.get(id)
      if (key) close(key)
    },
    close,
    action(id: ToastId, actionId: string) {
      const item = current(id)
      if (!item) return
      if (actionId === '__open') {
        item.onClick?.(item)
        close(id)
        return
      }
      const index = Number(actionId.split(':')[0])
      const action = item.actions?.[index]
      if (
        !action ||
        `${index}:${action.label ?? 'Action'}` !== actionId ||
        action.disabled ||
        action.loading
      )
        return
      const event = new MouseEvent('click', { cancelable: true })
      try {
        const handlers = Array.isArray(action.onClick) ? action.onClick : [action.onClick]
        for (const handler of handlers)
          if (typeof handler === 'function') void Promise.resolve(handler(event)).catch(reportError)
        if (!event.defaultPrevented) close(id)
      } catch (cause) {
        reportError(cause)
      }
    },
    pause(id: ToastId, reason: ToastPauseReason) {
      if (current(id)) timers.pause(id, reason)
    },
    resume(id: ToastId, reason: ToastPauseReason) {
      if (current(id)) timers.resume(id, reason)
    }
  }
}
export type Notifications = ReturnType<typeof createNotifications>
