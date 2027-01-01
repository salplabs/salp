import { isOperationRetired } from '@salplabs/ide-core/workspace'
import type { NotificationSink } from '~/shell/notifications/notifications'

/** What to tell the user about a failure. The build session can reject with a map or an object. */
export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error instanceof Map) {
    const entries = [...error.entries()].map(
      ([key, value]) => `${String(key)}: ${describeError(value)}`
    )
    return entries.length > 0
      ? entries.join('; ')
      : 'The workspace session returned an empty error map.'
  }
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.length > 0) return message
    try {
      const serialized = JSON.stringify(error)
      if (serialized && serialized !== '{}') return serialized
    } catch {
      // Fall through to a stable user-facing message for non-serializable errors.
    }
  }
  return 'The workspace session returned an unknown error.'
}

/** The single failures. A save of a project that is closed by now has nobody to tell. */
const failuresOf = (cause: unknown): unknown[] =>
  cause instanceof AggregateError
    ? cause.errors.flatMap(failuresOf)
    : isOperationRetired(cause)
      ? []
      : [cause]

/** Runs a save and tells the user if it fails, once. Returns whether it went through. */
export async function reportSave(
  toast: Pick<NotificationSink, 'add'>,
  save: () => void | Promise<void>
): Promise<boolean> {
  try {
    await save()
    return true
  } catch (cause) {
    const [failure] = failuresOf(cause)
    if (failure !== undefined)
      toast.add({
        id: 'save-failed',
        title: 'Save failed',
        description: describeError(failure),
        color: 'error',
        icon: 'i-lucide-alert-triangle'
      })
    return false
  }
}
