import { createEffect, createSignal, onCleanup, untrack, type Accessor } from '@solidjs/signals'
import type { UnusedFile } from '@salplabs/ide-runtime/protocol'

const EMPTY: ReadonlyMap<string, string> = new Map()

/** Most edits leave no other file unused. */
function isSame(shown: ReadonlyMap<string, string>, answer: readonly UnusedFile[]) {
  if (shown.size !== answer.length) return false
  for (const { path, reason } of answer) if (shown.get(path) !== reason) return false
  return true
}

/**
 * Unused project files by path, with why, refreshed after the project index
 * settles. Empty while disabled or after the project changes; within one
 * project a superseded or failed request keeps the last answer rather than
 * flashing every hint away, and the same answer again publishes nothing.
 */
export function useUnusedFiles(options: {
  enabled: () => boolean
  /** The open project; another project's hints never carry over. */
  project: () => unknown
  /** Changes whenever the project's index does. */
  revision: () => unknown
  request: () => Promise<readonly UnusedFile[] | null>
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
          answer => {
            if (current !== serial || !answer) return
            setFiles(shown =>
              isSame(shown, answer)
                ? shown
                : new Map(answer.map(({ path, reason }) => [path, reason]))
            )
          },
          () => {}
        )
      }, options.delay ?? 300)
    }
  )
  onCleanup(cancel)
  return files
}
