import type { ToastAction, ToastView } from '@salpland/ui'
import {
  createEffect,
  createMemo,
  createSignal,
  mapArray,
  onCleanup,
  untrack
} from '@solidjs/signals'

import type { Toast, useToast } from '~/composables/useToast'
import type { NotificationServices } from '../notifications/contracts'
import { createToastTimers } from './toastTimers'
import { windowModel } from './windows/model'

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
export function useNativeNotifications(
  toast: CanonicalToasts,
  reportError: (cause: unknown) => void
): NotificationServices {
  const tick = createSignal(0)
  let active = true
  let nextId = 0
  const nativeIds = new Map<number, string>()
  const current = (id: string | number) =>
    active ? toast.snapshot().find(item => item.id === id && item.open !== false) : undefined
  const close = (id: string | number) => {
    if (!current(id)) return
    toast.remove(id)
  }
  const timers = createToastTimers(close, () => {
    tick[1](previous => previous + 1)
  })
  const versions = new Map<string | number, string>()
  /** Moves the progress of the notifications that show; an idle app wakes for nothing. */
  let interval: ReturnType<typeof setInterval> | undefined
  createEffect(
    () =>
      toast.toasts().map(item => ({
        id: item.id,
        duration: item.duration,
        open: item.open,
        title: item.title,
        description: item.description,
        duplicate: item._duplicate
      })),
    items => {
      for (const id of versions.keys())
        if (!items.some(item => item.id === id && item.open !== false)) {
          versions.delete(id)
          timers.delete(id)
          for (const [native, key] of nativeIds) if (key === id) nativeIds.delete(native)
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
      if (!versions.size) {
        clearInterval(interval)
        interval = undefined
      } else interval ??= setInterval(() => tick[1](previous => previous + 1), 200)
      tick[1](previous => previous + 1)
    }
  )
  onCleanup(() => {
    active = false
    clearInterval(interval)
    timers.dispose()
    versions.clear()
    nativeIds.clear()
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
        tick[0]()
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
  const state = {
    get items() {
      return items()
    }
  }
  return windowModel(state, {
    add(input) {
      const id = ++nextId
      if (!active) return id
      const key = `solid:${id}`
      nativeIds.set(id, key)
      toast.add({
        ...input,
        id: key,
        color: input.tone === 'danger' ? 'error' : input.tone === 'default' ? 'neutral' : input.tone
      })
      return id
    },
    dismiss(id) {
      const key = nativeIds.get(id)
      if (key) close(key)
    },
    close,
    action(id, actionId) {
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
    pause(id, reason) {
      if (current(id)) timers.pause(id, reason)
    },
    resume(id, reason) {
      if (current(id)) timers.resume(id, reason)
    }
  } satisfies NotificationServices['commands'])
}
