import { createEffect, createSignal, onCleanup, untrack, type Accessor } from '@solidjs/signals'

const EMPTY: ReadonlyMap<string, string> = new Map()

/**
 * Unused project files by path, with why, refreshed after the project index
 * settles. Empty while disabled or after the project changes; within one
 * project a superseded or failed request keeps the last answer rather than
 * flashing every hint away.
 */
export function useUnusedFiles(options: {
  enabled: () => boolean
  /** The open project; another project's hints never carry over. */
  project: () => unknown
  /** Changes whenever the project's index does. */
  revision: () => unknown
  request: () => Promise<ReadonlyMap<string, string> | null>
  delay?: number
}): Accessor<ReadonlyMap<string, string>> {
  const [files, setFiles] = createSignal<ReadonlyMap<string, string>>(EMPTY)
  let serial = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    serial++
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  let shown: unknown
  createEffect(
    () => [options.enabled(), options.project(), options.revision()] as const,
    ([enabled, project]) => {
      cancel()
      if (!enabled || project !== shown) setFiles(() => EMPTY)
      shown = project
      if (!enabled) return
      const current = serial
      timer = setTimeout(() => {
        timer = undefined
        void untrack(options.request).then(
          next => {
            if (current === serial && next) setFiles(() => next)
          },
          () => {}
        )
      }, options.delay ?? 300)
    }
  )
  onCleanup(cancel)
  return files
}
