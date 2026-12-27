import { createSignal, runWithOwner } from '@solidjs/signals'

export type ToastId = string | number
export type ToastAction = {
  label?: string
  icon?: string
  disabled?: boolean
  loading?: boolean
  onClick?: ((event: MouseEvent) => unknown) | Array<(event: MouseEvent) => unknown>
}
export type Toast = {
  id: ToastId
  title?: string
  description?: string
  color?: string
  icon?: string
  duration?: number
  open?: boolean
  progress?: boolean
  actions?: ToastAction[]
  onClick?: (toast: Toast) => unknown
  _duplicate?: number
}

/** One application notification queue. Presentation owns timeout/pause behavior. */
export function createToastQueue() {
  let current: Toast[] = []
  const [toasts, publish] = createSignal<readonly Toast[]>([])
  function replace(next: Toast[]) {
    current = next
    runWithOwner(null, () => publish(next))
  }
  let sequence = 0
  return {
    toasts,
    snapshot: () => current,
    add(input: Omit<Toast, 'id'> & { id?: ToastId }) {
      const id = input.id ?? `toast:${++sequence}`
      const previous = current.find(item => item.id === id)
      const toast: Toast = {
        ...previous,
        ...input,
        id,
        open: true,
        _duplicate: previous ? (previous._duplicate ?? 0) + 1 : 0
      }
      replace(previous ? current.map(item => (item.id === id ? toast : item)) : [...current, toast])
      return toast
    },
    update(id: ToastId, input: Partial<Toast>) {
      replace(
        current.map(item =>
          item.id === id ? { ...item, ...input, id, _duplicate: (item._duplicate ?? 0) + 1 } : item
        )
      )
    },
    remove(id: ToastId) {
      replace(current.filter(item => item.id !== id))
    },
    clear() {
      replace([])
    }
  }
}
const queue = createToastQueue()
export function useToast() {
  return queue
}
