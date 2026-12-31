import { createMemo, untrack } from 'solid-js'
import type { InspectorScope } from './inspectorModel'
import { objectValue } from './inspectorModel'

/** Async reads belong to the selected resource
Solid retires superseded resolutions. */
export function useJigsawJson(scope: InspectorScope) {
  const path = createMemo(() => {
    const selection = scope.editor.selection[0]()
    return selection?.kind === 'structure' || selection?.kind === 'set' ? selection.path : null
  })
  return createMemo(async () => {
    const current = path()
    // The files say it first; the graph follows later, or alone if the disk changed.
    void scope.editor.fileRevision()
    void scope.editor.assembly()
    if (!current) return null
    const raw = await scope.editor.readJson(current)
    return untrack(scope.isCurrent) ? objectValue(raw) : null
  })
}
