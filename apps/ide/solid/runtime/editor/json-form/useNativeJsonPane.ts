import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import type { FormServer } from '../../../../app/features/json-form/formSchemas'
import { JsonPane, type JsonPaneOptions } from '../../../../app/features/json-form/jsonPane'
import { writeJsonFormViewState } from '../../../../app/features/json-form/jsonFormViewState'
import type { JsonFormSession } from '../../../../app/features/json-form/keptPane'
import type {
  EditorPaneHandle,
  SourcePosition
} from '../../../../app/workbench/editor/editorRegistry'
import type { DocumentResource } from '../../../../app/workbench/resources/editorResources'
import type { NativePane } from '../../../editor/nativePane'
import type { NativePaneAdapterInput } from '../nativePaneInput'
import { waitForText } from '../waitForText'
import { codeOptionsOf } from './codeOptions'
import { jsonRowCommandForKey } from './rowCommands'

type JsonProps = {
  documentKey?: string
  filePath?: string
  viewState?: Record<string, unknown>
  sourceResource?: DocumentResource<unknown>
  readonly?: boolean
  lspConnection?: FormServer['connection']
  lspClient?: FormServer['client']
  lspUri?: string | null
  onOpenSource?(position: SourcePosition): void
  onOpenFile?(path: string): void
  onStateChange?(state: unknown): void
}

/** One pane per open file. It works on the document of the session, and owns nothing of it. */
export function useNativeJsonPane(input: NativePaneAdapterInput) {
  const [pane, setPane] = createSignal<NativePane | null>(null)
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null)
  const [json, setJson] = createSignal<JsonPane | null>(null)
  const props = () => input.props() as JsonProps
  const admission = createMemo(
    () => {
      const context = input.context()
      const session = input.session()
      const { documentKey, filePath, sourceResource: source } = props()
      // The props of the last tab can still be there when the session is another one already.
      const isReady =
        context?.tab.kind === 'json-form' && !!session && documentKey === session.tab.id
      const key = input.key()
      if (!session || !isReady || !filePath || !source) return { key }
      return { key, session, source, waiting: waitForText(source, key, input.retry) }
    },
    {
      equals: (a, b) =>
        a.key === b.key &&
        a.session === b.session &&
        a.source === b.source &&
        a.waiting?.type === b.waiting?.type
    }
  )
  createEffect(admission, ({ key, session, source, waiting }) => {
    if (!session || !source) return
    if (waiting) {
      setPane(waiting)
      return () => setPane(null)
    }
    const isCurrent = () => input.isCurrent(session, key)
    const { filePath, viewState } = untrack(props)
    const { kept, listFiles } = (session.context ?? {}) as Partial<JsonFormSession>
    const options: JsonPaneOptions = {
      identity: key,
      filePath: filePath!,
      source,
      viewState,
      commandForKey: jsonRowCommandForKey,
      codeOptions: () => codeOptionsOf(input),
      openSource: position => {
        if (isCurrent()) untrack(props).onOpenSource?.(position)
      },
      openFile: path => {
        if (isCurrent()) untrack(props).onOpenFile?.(path)
      },
      listFiles,
      saveState: state => {
        if (isCurrent()) untrack(props).onStateChange?.(state)
      }
    }
    const current = untrack(() => kept?.take(options) ?? new JsonPane(options))
    // Moving around in the form saves nothing. Whoever stores the tab asks for its state.
    const stopSaving = session.connectViewState?.(() => {
      const state = {}
      writeJsonFormViewState(state, current.state())
      return state
    })
    setJson(current)
    setHandle(current.handle)
    setPane({
      type: 'feature',
      renderer: 'json-form',
      key,
      connectionId: Symbol('json-form-pane'),
      model: { getSnapshot: () => current, subscribe: () => () => {}, commands: null }
    })
    return () => {
      stopSaving?.()
      if (kept) kept.put(current)
      else current.dispose()
      setJson(null)
      setHandle(null)
      setPane(null)
    }
  })
  createEffect(
    () => {
      const { readonly, lspConnection, lspClient, lspUri } = props()
      return {
        current: json(),
        isReadonly: readonly === true,
        server: { connection: lspConnection, client: lspClient, uri: lspUri }
      }
    },
    ({ current, isReadonly, server }) => {
      current?.setReadonly(isReadonly)
      current?.connect(server)
    }
  )
  return { pane, handle }
}
