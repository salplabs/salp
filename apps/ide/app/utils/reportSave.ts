import type { NotificationSink } from '~/utils/notifications'

/** A save that failed after its owner told the user why. */
export class ReportedSaveError extends Error {}

/** What failed without anyone saying so yet. */
const unreported = (cause: unknown): unknown[] =>
  cause instanceof AggregateError
    ? cause.errors.flatMap(unreported)
    : cause instanceof ReportedSaveError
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
    const [failure] = unreported(cause)
    if (failure !== undefined)
      toast.add({
        id: 'save-failed',
        title: 'Save failed',
        description: failure instanceof Error ? failure.message : String(failure),
        color: 'error',
        icon: 'i-lucide-alert-triangle'
      })
    return false
  }
}
