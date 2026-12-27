import { createContext, createSignal, onSettled, useContext, type ParentProps } from 'solid-js'
import { ToastViewport } from './toast-viewport'

export type Toast = {
  id: number
  title: string
  description?: string
  tone?: 'default' | 'success' | 'warning' | 'danger'
}
export type ToastInput = Omit<Toast, 'id'> & { duration?: number }
export type ToastApi = { add(input: ToastInput): number; dismiss(id: number): void }
type ToastTimer = {
  timer?: ReturnType<typeof setTimeout>
  remaining: number
  startedAt: number
  paused: Set<'pointer' | 'focus'>
}
const ToastContext = createContext<ToastApi | null>(null)

/** Inject an existing notification owner without allocating a queue or timers. */
export function ToastApiProvider(props: ParentProps<{ api: ToastApi }>) {
  return <ToastContext value={props.api}>{props.children}</ToastContext>
}

/** One notification owner per host. Timed feedback stays readable during interaction. */
export function UiProvider(props: ParentProps) {
  const [toasts, setToasts] = createSignal<Toast[]>([])
  const timers = new Map<number, ToastTimer>()
  let nextId = 0
  let disposed = false
  const dismiss = (id: number) => {
    clearTimeout(timers.get(id)?.timer)
    timers.delete(id)
    if (!disposed) setToasts(items => items.filter(item => item.id !== id))
  }
  const schedule = (id: number, state: ToastTimer) => {
    state.startedAt = Date.now()
    state.timer = setTimeout(() => dismiss(id), state.remaining)
  }
  const pause = (id: number, reason: 'pointer' | 'focus') => {
    const state = timers.get(id)
    if (!state || state.paused.has(reason)) return
    if (!state.paused.size) {
      clearTimeout(state.timer)
      state.remaining = Math.max(0, state.remaining - (Date.now() - state.startedAt))
    }
    state.paused.add(reason)
  }
  const resume = (id: number, reason: 'pointer' | 'focus') => {
    const state = timers.get(id)
    if (!state || !state.paused.delete(reason) || state.paused.size || disposed) return
    schedule(id, state)
  }
  const api: ToastApi = {
    add(input) {
      const id = ++nextId
      if (disposed) return id
      setToasts(items => [...items, { ...input, id }])
      if (input.duration !== 0) {
        const state: ToastTimer = {
          remaining: Math.max(0, input.duration ?? 5000),
          startedAt: Date.now(),
          paused: new Set()
        }
        timers.set(id, state)
        schedule(id, state)
      }
      return id
    },
    dismiss
  }
  onSettled(() => () => {
    disposed = true
    for (const state of timers.values()) clearTimeout(state.timer)
    timers.clear()
  })
  return (
    <ToastContext value={api}>
      {props.children}
      <ToastViewport items={toasts()} onDismiss={dismiss} onPause={pause} onResume={resume} />
    </ToastContext>
  )
}
export function useOptionalToast(): ToastApi | null {
  return useContext(ToastContext)
}
export function useToast(): ToastApi {
  const api = useOptionalToast()
  if (!api)
    throw new Error(
      'useToast requires UiProvider. Use useOptionalToast for an optional notification host.'
    )
  return api
}
export const ToastProvider = UiProvider
