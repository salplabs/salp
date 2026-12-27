import { createSignal, runWithOwner } from '@solidjs/signals'

/** Submission admission is immediate; Solid publishes its current result to dialogs. */
export function useDialogTask(onError?: (message: string) => void) {
  let admitted = false
  let message: string | null = null
  const [pending, setPending] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  function publish() {
    runWithOwner(null, () => {
      setPending(admitted)
      setError(message)
    })
  }
  async function run(
    work: () => void | Promise<void>,
    reportError = onError,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (admitted) return false
    admitted = true
    message = null
    publish()
    try {
      await work()
      return isCurrent()
    } catch (cause) {
      if (!isCurrent()) return false
      message = cause instanceof Error ? cause.message : String(cause)
      reportError?.(message)
      return false
    } finally {
      admitted = false
      publish()
    }
  }
  return {
    pending,
    error,
    clearError() {
      message = null
      publish()
    },
    snapshot: () => ({ pending: admitted, error: message }),
    run
  }
}
