import type { EditorSession } from '../editor/editorDefinitions'
import type { DocumentResource } from '../resources/editorResources'
import type {
  CodeMirrorDocumentPort,
  CodeMirrorViewState,
  CodeMirrorViewStatePort
} from './runtime/types'

const documents = new WeakMap<object, CodeMirrorDocumentPort>()

export function createCodeMirrorDocumentPort(
  resource: DocumentResource<unknown>
): CodeMirrorDocumentPort
export function createCodeMirrorDocumentPort(
  resource: DocumentResource<unknown> | undefined
): CodeMirrorDocumentPort | undefined
export function createCodeMirrorDocumentPort(
  resource: DocumentResource<unknown> | undefined
): CodeMirrorDocumentPort | undefined {
  if (!resource) return undefined
  let port = documents.get(resource)
  if (!port) {
    port = {
      get identity() {
        return resource.identity
      },
      // CodeMirror callbacks are commands: never wait for a settled publication
      // to observe a source or history change made in this same interaction.
      source: () => resource.snapshot().source,
      loading: () => resource.snapshot().loading,
      dirty: () => resource.snapshot().dirty,
      revision: () => resource.snapshot().revision,
      historyRestore: () => resource.historyRestore?.(),
      history: {
        get canUndo() {
          return resource.history.canUndo
        },
        get canRedo() {
          return resource.history.canRedo
        }
      },
      commitSource: (source, options) => resource.commitSource(source, options),
      undo: () => resource.undo(),
      redo: () => resource.redo(),
      markClean: () => resource.markClean(),
      flush: () => resource.flush()
    }
    documents.set(resource, port)
  }
  return port
}

const views = new WeakMap<object, CodeMirrorViewStatePort>()

/** Where a text editor finds its selection and scroll position again. */
export function createCodeMirrorViewStatePort(
  session: Pick<EditorSession, 'viewState' | 'snapshotViewState' | 'connectViewState'>
): CodeMirrorViewStatePort {
  const known = views.get(session)
  if (known) return known
  const saved = () => (session.snapshotViewState?.() ?? session.viewState) as CodeMirrorViewState
  const port: CodeMirrorViewStatePort = {
    selection: () => saved().textSelection,
    scroll: () => saved().textScroll,
    connect: read => session.connectViewState?.(read) ?? (() => {})
  }
  views.set(session, port)
  return port
}
