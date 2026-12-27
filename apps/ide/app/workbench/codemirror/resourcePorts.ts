import { $PROXY } from '@solidjs/signals'
import type { DocumentResource } from '../resources/editorResources'
import type { CodeMirrorDocumentPort, CodeMirrorViewStatePort } from './runtime/types'

const documents = new WeakMap<object, CodeMirrorDocumentPort>()
type ViewState = Record<string, unknown>
type CodeMirrorViewStateWriter = (edit: (draft: ViewState) => void) => void
type CodeMirrorViewStateSnapshot = () => Readonly<ViewState>
type ViewEntry = {
  port: CodeMirrorViewStatePort
  write?: CodeMirrorViewStateWriter
  snapshot?: CodeMirrorViewStateSnapshot
}
const views = new WeakMap<object, ViewEntry>()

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

export function createCodeMirrorViewStatePort(
  state: ViewState,
  write?: CodeMirrorViewStateWriter,
  readSnapshot?: CodeMirrorViewStateSnapshot
): CodeMirrorViewStatePort
export function createCodeMirrorViewStatePort(
  state: ViewState | null | undefined,
  write?: CodeMirrorViewStateWriter,
  readSnapshot?: CodeMirrorViewStateSnapshot
): CodeMirrorViewStatePort | undefined
export function createCodeMirrorViewStatePort(
  state: ViewState | null | undefined,
  write?: CodeMirrorViewStateWriter,
  readSnapshot?: CodeMirrorViewStateSnapshot
): CodeMirrorViewStatePort | undefined {
  if (!state) return undefined
  let entry = views.get(state)
  if (!entry) {
    const update = (edit: (draft: ViewState) => void) => {
      if (entry!.write) entry!.write(edit)
      else {
        // Plain fixture/older editor records retain their structural port.
        // A native store can only be changed through its owning session command.
        if ((state as { [$PROXY]?: unknown })[$PROXY])
          throw new Error('CodeMirror view state requires an update command.')
        edit(state)
      }
    }
    entry = {
      port: {
        selection: () => (entry!.snapshot?.() ?? state).textSelection,
        scroll: () =>
          (entry!.snapshot?.() ?? state).textScroll as { top?: number; left?: number } | undefined,
        setSelection: selection =>
          update(draft => {
            draft.textSelection = selection
          }),
        setScroll: scroll =>
          update(draft => {
            draft.textScroll = scroll
          })
      }
    }
    views.set(state, entry)
  }
  entry.write = write
  entry.snapshot = readSnapshot
  return entry.port
}
