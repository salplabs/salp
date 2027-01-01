import type { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { createSignal, runWithOwner } from '@solidjs/signals'
import { normalizeDocumentPath } from './documentIdentity'

export type DocumentLocation = { path: string; line: number; column: number; tabId?: string }
const same = (left: DocumentLocation | undefined, right: DocumentLocation) =>
  left?.path === right.path &&
  left.line === right.line &&
  left.column === right.column &&
  left.tabId === right.tabId
const normalize = (value: DocumentLocation): DocumentLocation => ({
  ...value,
  path: normalizeDocumentPath(value.path),
  line: Math.max(1, Math.floor(value.line || 1)),
  column: Math.max(1, Math.floor(value.column || 1))
})

/** Explicit navigation only. Cursor movement is sampled when departing, never subscribed. */
export function createLocationHistory(
  options: {
    scope(): unknown
    current?(): DocumentLocation | null
    open(location: DocumentLocation, current: () => boolean): Promise<boolean>
  },
  limit = 200
) {
  let scope = options.scope(),
    entries: DocumentLocation[] = [],
    cursor = -1,
    version = 0,
    active = true
  const [revision, publish] = createSignal(0)
  const changed = () => runWithOwner(null, () => publish(++version))
  function synchronize() {
    const next = options.scope()
    if (next !== scope) {
      scope = next
      entries = []
      cursor = -1
      changed()
    }
    return active && !!scope
  }
  return {
    canGo(direction: -1 | 1) {
      void revision()
      return synchronize() && cursor + direction >= 0 && cursor + direction < entries.length
    },
    record(origin: DocumentLocation | null, target: DocumentLocation) {
      if (!synchronize()) return
      entries = entries.slice(0, cursor + 1)
      for (const value of [origin, target])
        if (value) {
          const location = normalize(value)
          if (!same(entries.at(-1), location)) entries.push(location)
        }
      entries = entries.slice(-Math.max(2, limit))
      cursor = entries.length - 1
      changed()
    },
    /** Going back to a renamed file opens it under its new name. */
    move(move: WorkspaceMove) {
      for (const [index, entry] of entries.entries()) {
        const path = move.destination(entry.path)
        if (path !== undefined) entries[index] = normalize({ ...entry, path })
      }
    },
    async go(direction: -1 | 1) {
      if (!this.canGo(direction)) return false
      const departure = options.current?.()
      if (
        departure &&
        entries[cursor]?.path === normalize(departure).path &&
        entries[cursor]?.tabId === departure.tabId
      )
        entries[cursor] = normalize(departure)
      const target = cursor + direction,
        location = entries[target]!,
        owner = scope,
        request = version
      const current = () => active && options.scope() === owner && version === request
      const opened = await options.open(location, current)
      if (!current()) return false
      if (opened) cursor = target
      else {
        entries.splice(target, 1)
        if (target < cursor) cursor--
      }
      changed()
      return opened
    },
    dispose() {
      active = false
      entries = []
      cursor = -1
      changed()
    }
  }
}

/** Consume auxiliary buttons only inside an eligible workbench with a usable target. */
export function locationMouseNavigation(
  history: Pick<ReturnType<typeof createLocationHistory>, 'canGo' | 'go'>,
  eligible: (target: EventTarget | null) => boolean
) {
  const consumed = new Set<number>()
  return (event: MouseEvent) => {
    const direction = event.button === 3 ? -1 : event.button === 4 ? 1 : null
    if (!direction || event.defaultPrevented || !eligible(event.target)) return
    if (event.type === 'auxclick') {
      if (consumed.delete(event.button)) event.preventDefault()
      return
    }
    if (event.type !== 'mousedown') return
    consumed.delete(event.button)
    if (!history.canGo(direction)) return
    consumed.add(event.button)
    event.preventDefault()
    event.stopPropagation()
    void history.go(direction)
  }
}
