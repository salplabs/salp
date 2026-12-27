import { EditorSelection, type EditorState } from '@codemirror/state'
import { closeEditorDialog } from '../editorPanels'
import type { CodeMirrorHistoryAdapter } from '../codeMirrorHistoryAdapter'
import type { CodeMirrorContext } from './context'
import type { TextProjection } from './projection'
import type { EditorConfiguration } from './configuration'
import { documentChange, normalizeLineEndings } from './textChanges'
import { isActiveView } from './viewState'

function savedSelection(json: unknown, length: number): EditorSelection | undefined {
  if (!json) return undefined
  try {
    const selection = EditorSelection.fromJSON(json)
    return selection.ranges.every(range => range.anchor <= length && range.head <= length)
      ? selection
      : undefined
  } catch {
    return undefined
  }
}

type SavedState = { state: EditorState; source: string }

/** Per-view saved states and canonical inbound-source admission. */
export function createEditorDocuments(
  context: CodeMirrorContext,
  projection: TextProjection,
  configuration: EditorConfiguration,
  history: CodeMirrorHistoryAdapter
) {
  // Saved states belong to their document, so closing it releases them. Sources without a
  // document belong to this view.
  const saved = new WeakMap<object, Map<string, SavedState>>()
  const viewOwner = {}
  let activeStates: Map<string, SavedState> | null = null
  let activeKey: string | null = null
  let activeResource: string | null = null
  let boundResource: typeof context.document
  let boundIdentity: string | null = null
  const key = () => context.input.documentKey ?? '__default__'
  const statesOf = (document: typeof context.document) => {
    const owner = document ?? viewOwner
    let states = saved.get(owner)
    if (!states) saved.set(owner, (states = new Map()))
    return states
  }
  const cacheCurrent = () => {
    projection.flush()
    if (context.view && activeKey !== null)
      activeStates?.set(activeKey, { state: context.view.state, source: projection.value() })
  }
  const switchDocument = (nextKey: string, source: string) => {
    const view = context.view
    if (!view) return
    projection.flush()
    closeEditorDialog(view)
    configuration.detachLsp()
    history.reset()
    cacheCurrent()
    const normalized = normalizeLineEndings(source)
    activeStates = statesOf(context.document)
    // A document that attaches to a view already showing it takes over the shown state.
    const attaches = activeResource === null && nextKey === activeKey
    const cached =
      activeStates.get(nextKey) ??
      (attaches ? { state: view.state, source: projection.value() } : undefined)
    const state = cached
      ? cached.source === normalized
        ? cached.state
        : cached.state.update({
            changes: { from: 0, to: cached.state.doc.length, insert: normalized }
          }).state
      : configuration.createState(normalized)
    view.setState(state)
    activeKey = nextKey
    activeResource = context.document?.identity ?? null
    projection.reset(normalized)
    configuration.refreshDocument()
  }
  /**
   * Apply canonical source. After undo/redo (`restore`), the active view takes
   * the selection saved with that history entry and scrolls to it; other views
   * of the document only map their selection through the change.
   */
  const replaceDocument = (source: string, restore?: { readonly selection?: unknown }) => {
    const view = context.view
    if (!view) return
    projection.flush()
    const normalized = normalizeLineEndings(source)
    if (projection.value() === normalized) return
    const changes = documentChange(projection.value(), normalized)
    const selection =
      restore && isActiveView(view)
        ? (savedSelection(restore.selection, normalized.length) ??
          // Entries from non-text editors carry no selection: land after the change.
          EditorSelection.cursor(changes.from + changes.insert.length))
        : undefined
    projection.suppress(() => {
      view.dispatch({ changes, ...(selection && { selection, scrollIntoView: true }) })
    })
  }
  return {
    key,
    switchDocument,
    cacheCurrent,
    initialize(state: EditorState, source: string) {
      activeKey = key()
      activeResource = context.document?.identity ?? null
      activeStates = statesOf(context.document)
      projection.reset(source)
    },
    synchronizeResource() {
      const resource = context.document
      if (!resource || context.standalone() || !context.view) return
      const next = resource.source()
      const normalized = normalizeLineEndings(
        next === '' && resource.loading() ? projection.value() : (next ?? context.input.modelValue)
      )
      if (
        normalized === projection.value() &&
        resource.identity === boundIdentity &&
        resource === boundResource
      )
        return
      if (resource.identity !== activeResource) switchDocument(key(), normalized)
      else if (!projection.acknowledges(resource, normalized) && normalized !== projection.value())
        replaceDocument(normalized, resource.historyRestore?.())
      // A replaced port keeps the view, so the state it shows is saved with the new one.
      activeStates = statesOf(resource)
      boundIdentity = resource.identity
      boundResource = resource
    },
    synchronizeModel() {
      if (context.document && !context.standalone()) return
      const normalized = normalizeLineEndings(context.input.modelValue)
      if (normalized === projection.value()) return
      replaceDocument(normalized)
      if (context.standalone()) projection.emitDirty(projection.dirty())
    },
    dispose() {
      activeStates = null
    }
  }
}
