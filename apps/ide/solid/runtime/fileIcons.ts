import { createMemo, createSignal, mapArray } from '@solidjs/signals'

/**
 * Icons of the files mounted rows ask for, by path. Each path resolves on its
 * own, so an answer from the classifier or a new request resolves that path
 * only. Requests made in one turn publish together.
 */
export function createFileIcons<Icon>(
  resolve: (path: string) => Icon,
  /** Which requested paths have an icon now; reactive. */
  isShown: (path: string) => boolean = () => true
) {
  const requested = new Set<string>()
  const revision = createSignal(0)
  const shown = createMemo(() => {
    revision[0]()
    return [...requested].filter(isShown)
  })
  const entries = mapArray(shown, path => {
    const icon = createMemo(() => resolve(path))
    return () => [path, icon()] as const
  })
  const icons = createMemo<Record<string, Icon>>(() =>
    Object.fromEntries(entries().map(entry => entry()))
  )
  const changed = () => revision[1](value => value + 1)
  return {
    icons,
    request(path: string) {
      if (requested.has(path)) return
      requested.add(path)
      changed()
    },
    clear() {
      if (!requested.size) return
      requested.clear()
      changed()
    }
  }
}
