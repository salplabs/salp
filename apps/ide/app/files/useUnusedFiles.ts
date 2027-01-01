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
  visible: () => boolean
  /** The open project; another project's hints never carry over. */
  project: () => unknown
  /** Changes whenever the project's index does. */
  revision: () => number | null
  request: () => Promise<readonly UnusedFile[] | null>
  delay?: number
}): Accessor<ReadonlyMap<string, string>> {
  const [files, setFiles] = createSignal<ReadonlyMap<string, string>>(EMPTY)
  let shown: unknown
  let requested: { revision: number } | undefined
  createEffect(
    () => {
      const enabled = options.enabled()
      const visible = enabled && options.visible()
      return {
        enabled,
        visible,
        project: options.project(),
        revision: visible ? options.revision() : null
      }
    },
    ({ enabled, visible, project, revision }) => {
      if (!enabled || project !== shown) {
        requested = undefined
        setFiles(() => EMPTY)
      }
      shown = project
      if (!visible || requested?.revision === revision) return
      requested = undefined
      if (revision === null) return
      const timer = setTimeout(() => {
        const current = (requested = { revision })
        void untrack(options.request).then(
          answer => {
            if (current !== requested || !answer) return
            setFiles(shown =>
              isSame(shown, answer)
                ? shown
                : new Map(answer.map(({ path, reason }) => [path, reason]))
            )
          },
          () => {}
        )
      }, options.delay ?? 300)
      return () => clearTimeout(timer)
    }
  )
  onCleanup(() => {
    requested = undefined
  })
  return files
}
