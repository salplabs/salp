import { createEffect, createMemo, createSignal, getOwner, untrack } from 'solid-js'
import { createLifetime } from '../../../../app/runtime/owner'
import { editorPanelCacheForSession } from '../../../../app/workbench/panels/editorPanelLayoutCache'
import { jsonRowCommandForKey } from './rowCommands'
import type { EditorPaneHandle } from '../../../../app/workbench/editor/editorRegistry'
import type { DocumentResource } from '../../../../app/workbench/resources/editorResources'
import {
  closeHeadlessLspDocument,
  syncHeadlessLspDocument,
  type HeadlessLspDocumentState
} from '../../../../app/workbench/lsp/headlessLspDocument'
import type { NativePane } from '../../../editor/nativePane'
import { createJsonVisualModel } from '../../../features/json-form/createJsonVisualModel'
import type { JsonDocumentSnapshot } from '../../../features/json-form/jsonModelPorts'
import type { NativePaneAdapterInput } from '../nativePaneInput'
/** Connect canonical document sessions to native JSON presentation state. */
export function useNativeJsonPane(input: NativePaneAdapterInput) {
  const [pane, setPane] = createSignal<NativePane | null>(null)
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null)
  const owner = getOwner()
  // Admit one coherent native snapshot. A synchronous legacy session event can
  // precede its new definition props; capturing that older callback loses saves.
  const admission = createMemo(
    () => {
      const key = input.key(),
        session = input.session(),
        context = input.context(),
        props = input.props()
      const kind = context?.tab.kind
      const resource = session?.resources.find(resource => resource.kind === 'document') as
        | DocumentResource<unknown>
        | undefined
      const document = resource?.read()
      const matchingProps = kind !== 'json-form' || props.documentKey === session?.tab.id
      const validated = !matchingProps
        ? false
        : !document || document.revision > 0 || document.sourceError !== null
          ? true
          : (document.error ?? false)
      return { key, session, kind, props, validated, ready: !!context }
    },
    {
      equals: (previous, next) =>
        previous?.key === next.key &&
        previous.session === next.session &&
        previous.kind === next.kind &&
        previous.ready === next.ready &&
        previous.validated === next.validated
    }
  )
  createEffect(admission, ({ key, session, kind, props, validated, ready }) => {
    setPane(null)
    setHandle(null)
    if (kind !== 'json-form' || !session || !ready) return
    if (validated !== true) {
      setPane(
        typeof validated === 'string'
          ? { type: 'error', key, message: validated, retry: input.retry }
          : { type: 'loading', key, message: 'Loading Visual Editor…' }
      )
      return
    }
    const scope = createLifetime(owner)
    let disposed = false
    const current = () => untrack(() => !disposed && input.isCurrent(session, key))
    const documentKey = String(props.documentKey ?? ''),
      filePath = String(props.filePath ?? '')
    const onStateChange = props.onStateChange as ((state: unknown) => void) | undefined
    const openSource = props.onOpenSource as (() => void) | undefined
    const resource = session.resources.find(resource => resource.kind === 'document') as
      | DocumentResource<unknown>
      | undefined
    const read = (): JsonDocumentSnapshot => {
      const props = input.props()
      const document = resource?.read()
      const source = document?.source ?? String(props.modelValue ?? '')
      let value = document?.parsed
      if (!resource) {
        try {
          value = JSON.parse(source)
        } catch {
          value = undefined
        }
      }
      return {
        source,
        value,
        syntaxError:
          document?.sourceError ??
          (!resource && value === undefined ? 'The document is not valid JSON.' : null),
        readOnly: !!props.readonly || !resource,
        connection: props.lspConnection,
        workspace: props.lspWorkspace,
        uri: props.lspUri as string | undefined
      } as JsonDocumentSnapshot
    }
    let lspDocument: HeadlessLspDocumentState = { workspace: null, uri: null }
    const native = scope.run(() =>
      createJsonVisualModel({
        commandForKey: jsonRowCommandForKey,
        panelCache: editorPanelCacheForSession(session),
        documentKey,
        filePath,
        viewState: props.viewState as Record<string, unknown> | undefined,
        initial: read(),
        current,
        transform: (update, options) =>
          current() && resource ? resource.transform(update, options) : Promise.resolve(false),
        persist: state => onStateChange?.(state),
        openSource: () => {
          if (current()) openSource?.()
        },
        codeOptions: language =>
          untrack(() => {
            const context = input.context()
            return {
              modelValue: '',
              language,
              lspClient: context?.lspClient,
              lspUri: context?.lspUri,
              filePath,
              colorMode: context?.colorMode,
              theme: context?.theme,
              fontSize: context?.fontSize,
              tabSize: context?.tabSize,
              indentSpaces: context?.indentSpaces
            }
          })
      })
    )!
    // Publish only canonical document and service changes into the native model.
    scope.run(() =>
      createEffect(read, snapshot => {
        native.update(snapshot)
        lspDocument = syncHeadlessLspDocument(
          lspDocument,
          snapshot.workspace,
          snapshot.uri,
          filePath,
          snapshot.source
        )
      })
    )
    session.panels = native.layout
    setHandle(native.handle)
    setPane({
      type: 'feature',
      renderer: 'json-form',
      key,
      connectionId: Symbol('json-form-pane'),
      model: native.model
    })
    return () => {
      native.dispose()
      disposed = true
      scope.dispose()
      lspDocument = closeHeadlessLspDocument(lspDocument)
      if (session.panels === native.layout) delete session.panels
    }
  })
  return { pane, handle }
}
