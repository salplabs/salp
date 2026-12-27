import type { ViewUpdate } from '@codemirror/view'
import type { CodeMirrorHistoryAdapter } from '../codeMirrorHistoryAdapter'
import type { StringPatch } from '../../editor/history'
import type { CodeMirrorDocumentPort } from './types'
import type { CodeMirrorContext } from './context'
import { normalizeLineEndings, singleDocEdit } from './textChanges'
import { recordFocus, recordSelection } from './viewState'

/** Frame-batched text projection; canonical resource history remains the owner. */
export function createTextProjection(
  context: CodeMirrorContext,
  history: CodeMirrorHistoryAdapter
) {
  let value = normalizeLineEndings(context.input.modelValue)
  let baseline = value
  let lastDirty = false
  let suppressed = false
  let frame: number | null = null
  let pending = false
  let historyGroup: string | undefined
  let edit: StringPatch | undefined
  let selectionBefore: unknown
  let selectionAfter: unknown
  let standalone = false
  let resource: CodeMirrorDocumentPort | undefined
  const publications = new Set<{ resource: CodeMirrorDocumentPort; source: string }>()
  const emitDirty = (dirty: boolean) => {
    if (dirty === lastDirty) return
    lastDirty = dirty
    context.options.onDirty?.(dirty)
  }
  const publish = (source: string, local: boolean) => {
    if (source === value) return
    value = source
    context.options.onModelValue?.(source)
    if (local) emitDirty(source !== baseline)
  }
  const cancelFrame = () => {
    if (frame === null) return
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    else clearTimeout(frame)
    frame = null
  }
  const flush = () => {
    cancelFrame()
    if (!pending || !context.view) return
    pending = false
    const source = context.view.state.doc.toString()
    if (!standalone && resource) {
      const publication = { resource, source }
      publications.add(publication)
      const settled = () => publications.delete(publication)
      const selections = { selectionBefore, selectionAfter }
      void resource
        .commitSource(source, { historyGroup, deferParse: true, edit, selections })
        .then(settled, settled)
    }
    historyGroup = undefined
    edit = undefined
    selectionBefore = undefined
    selectionAfter = undefined
    resource = undefined
    publish(source, standalone)
  }
  const schedule = (update: ViewUpdate, group: string | undefined) => {
    const first = !pending
    pending = true
    standalone = context.standalone()
    historyGroup ??= group
    edit = first ? singleDocEdit(update) : undefined
    // The selection the edit itself left, not one a later selection-only
    // update in the same frame moved to.
    selectionAfter = update.state.selection.toJSON()
    if (first) {
      resource = context.document
      selectionBefore = update.startState.selection.toJSON()
    }
    if (frame !== null) return
    const run = () => {
      frame = null
      flush()
    }
    frame =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(run)
        : (setTimeout(run, 16) as unknown as number)
  }
  return {
    flush,
    pending: () => pending,
    value: () => value,
    dirty: () => (context.standalone() ? value !== baseline : (context.document?.dirty() ?? false)),
    reset: (source: string) => {
      value = source
      if (context.standalone()) baseline = source
    },
    markClean: () => {
      flush()
      if (!context.standalone()) context.document?.markClean()
      else {
        baseline = value
        emitDirty(false)
      }
    },
    emitDirty,
    suppress: (apply: () => void) => {
      suppressed = true
      history.reset()
      try {
        apply()
      } finally {
        suppressed = false
      }
    },
    acknowledges: (current: CodeMirrorDocumentPort | undefined, source: string) =>
      [...publications].some(
        publication => publication.resource === current && publication.source === source
      ),
    onUpdate: (update: ViewUpdate) => {
      recordFocus(update)
      if (update.selectionSet || update.docChanged) {
        recordSelection(context, update)
        const head = update.state.selection.main.head
        const line = update.state.doc.lineAt(head)
        context.options.onCursor?.({ line: line.number, column: head - line.from + 1 })
      }
      if (!update.docChanged) {
        if (update.selectionSet) history.reset()
        return
      }
      // Inbound source changes are already canonical. Keep the projection in
      // step with the view immediately, without a frame or a resource echo.
      if (suppressed) {
        publish(update.state.doc.toString(), false)
        return
      }
      const local = context.standalone()
      const group = local ? (history.reset(), undefined) : history.historyGroup(update)
      if (local) publish(update.state.doc.toString(), true)
      else schedule(update, group)
    }
  }
}
export type TextProjection = ReturnType<typeof createTextProjection>
