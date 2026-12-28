import { EditorView } from '@codemirror/view'
import { redo, undo } from '@codemirror/commands'
import { createCodeMirrorHistoryAdapter, runCodeMirrorHistory } from '../codeMirrorHistoryAdapter'
import type { CodeMirrorContext } from './context'
import { createTextProjection } from './projection'
import { createEditorConfiguration } from './configuration'
import { createEditorDocuments } from './documents'
import { createEditorClipboard } from './clipboard'
import { createEditorActions } from './actions'
import { createEditorHandle } from './handle'
import { bindViewState, restoreSelection } from './viewState'
import { normalizeLineEndings } from './textChanges'
import {
  normalizeRuntimeInput,
  type CodeMirrorRuntime,
  type CodeMirrorRuntimeOptions,
  type CodeMirrorRuntimeSnapshot
} from './types'

/** Framework-neutral view lifetime; the host retains documents, history and LSP clients. */
export function createCodeMirrorRuntime(options: CodeMirrorRuntimeOptions): CodeMirrorRuntime {
  let disposed = false
  let mounted = false
  let viewState: ReturnType<typeof bindViewState> | undefined
  let snapshot: CodeMirrorRuntimeSnapshot = { panels: null, error: null }
  const listeners = new Set<(snapshot: CodeMirrorRuntimeSnapshot) => void>()
  const context: CodeMirrorContext = {
    input: normalizeRuntimeInput(options.input()),
    document: options.document?.(),
    view: null,
    options,
    standalone: () => !context.input.boundToDocumentResource || !context.document
  }
  const publish = (next: CodeMirrorRuntimeSnapshot) => {
    if (disposed) return
    snapshot = next
    for (const listener of listeners) listener(snapshot)
  }
  const history = createCodeMirrorHistoryAdapter(() => {
    if (context.standalone()) return undefined
    projection.flush()
    return context.document
  })
  const projection = createTextProjection(context, history)
  const configuration = createEditorConfiguration(context, history, projection.onUpdate, panels =>
    publish({ ...snapshot, panels })
  )
  const documents = createEditorDocuments(context, projection, configuration, history)
  const clipboard = createEditorClipboard(context)
  const runHistory = (direction: 'undo' | 'redo') => {
    projection.flush()
    if (!context.standalone()) runCodeMirrorHistory(context.document, direction)
    else if (context.view) (direction === 'undo' ? undo : redo)(context.view)
  }
  const actions = createEditorActions(context, clipboard, runHistory)
  const observeResource = () => ({
    resource: context.document,
    identity: context.document?.identity,
    source: context.document?.source(),
    loading: context.document?.loading(),
    revision: context.document?.revision?.()
  })
  let observedResource = observeResource()
  const handle = createEditorHandle(
    context,
    projection,
    clipboard,
    actions,
    runHistory,
    () => !disposed
  )
  const update = () => {
    if (disposed) return
    const previous = context.input
    const next = normalizeRuntimeInput(options.input())
    const resource = options.document?.()
    // Pending typing belongs to the previous binding, even if the host changes
    // its resource getter before the adapter's next notification.
    if (resource !== context.document || next.documentKey !== previous.documentKey)
      projection.flush()
    viewState?.prepare(next)
    context.input = next
    context.document = resource
    const observed = observeResource()
    const switched =
      next.documentKey !== undefined && next.documentKey !== previous.documentKey && !!context.view
    if (switched)
      documents.switchDocument(
        next.documentKey!,
        (context.standalone() ? next.modelValue : resource?.source()) ?? next.modelValue
      )
    if (
      observed.resource !== observedResource.resource ||
      observed.identity !== observedResource.identity ||
      observed.source !== observedResource.source ||
      observed.loading !== observedResource.loading ||
      observed.revision !== observedResource.revision
    )
      documents.synchronizeResource()
    if (next.modelValue !== previous.modelValue) documents.synchronizeModel()
    if (!switched) configuration.update(previous)
    viewState?.follow()
    observedResource = observed
  }
  return {
    handle,
    update,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    contextMenuActions() {
      projection.flush()
      return actions.contextMenuActions()
    },
    mount(element) {
      if (disposed || mounted) return
      mounted = true
      update()
      try {
        const resource = context.document
        const source = context.standalone() ? undefined : resource?.source()
        const initial = normalizeLineEndings(
          source === undefined || (source === '' && resource?.loading())
            ? context.input.modelValue
            : source
        )
        const state = restoreSelection(context, configuration.createState(initial))
        documents.initialize(state, initial)
        const view = new EditorView({ state, parent: element })
        if (disposed) {
          view.destroy()
          return
        }
        context.view = view
        viewState = bindViewState(context)
        configuration.attachLsp()
        configuration.observeColorMode()
        observedResource = observeResource()
      } catch (error) {
        publish({ ...snapshot, error: error instanceof Error ? error.message : String(error) })
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      listeners.clear()
      configuration.dispose()
      projection.flush()
      documents.cacheCurrent()
      viewState?.dispose()
      context.view?.destroy()
      context.view = null
      context.document = undefined
      history.dispose()
      documents.dispose()
      snapshot = { panels: null, error: null }
    }
  }
}
