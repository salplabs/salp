import {
  createMemo,
  getOwner,
  isPending,
  onCleanup,
  runWithOwner,
  until,
  untrack
} from '@solidjs/signals'

type InitialWorkspaceRestoreOptions = {
  restore(signal: AbortSignal): Promise<void>
  afterRestore(): Promise<void>
  onError(cause: unknown): void
}

/** Resolve the saved-workspace plan immediately; catalog discovery is independent. */
export function useInitialWorkspaceRestore(options: InitialWorkspaceRestoreOptions) {
  const owner = getOwner()
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const completed = createMemo<true | null>(
    () =>
      untrack(() => options.restore(controller.signal))
        .then(async () => {
          if (!controller.signal.aborted) await untrack(options.afterRestore)
          return true as const
        })
        .catch(cause => {
          if (!controller.signal.aborted) untrack(() => options.onError(cause))
          return true as const
        }),
    { loadingValue: null }
  )
  const pending = createMemo(() => isPending(completed) || completed() !== true)
  const ready = runWithOwner(owner, () =>
    until(() => (completed() === true ? true : undefined), { signal: controller.signal })
  ).then(
    () => {},
    cause => {
      if (!controller.signal.aborted) throw cause
    }
  )
  return { pending, ready }
}
