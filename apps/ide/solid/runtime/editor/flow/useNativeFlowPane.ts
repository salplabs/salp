import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import { FlowPane } from '../../../../app/features/flow/flowPane'
import type { EditorPaneHandle } from '../../../../app/workbench/editor/editorRegistry'
import type { IdeLanguageClient } from '../../../../app/workbench/lsp/ideLanguageClient'
import type { DocumentResource } from '../../../../app/workbench/resources/editorResources'
import type { LanguageServerConnection } from '@salpland/ide-runtime/browser'
import type { FlowServices } from '../../../features/flow/contracts'
import type { NativePane } from '../../../editor/nativePane'
import type { NativePaneAdapterInput } from '../nativePaneInput'
import { jsonRowCommandForKey } from '../json-form/rowCommands'
import { waitForText } from '../waitForText'

type FlowProps = {
  documentKey?: string
  filePath?: string
  viewState?: Record<string, unknown>
  sourceResource?: DocumentResource<unknown>
  layoutResource?: DocumentResource<unknown>
  readonly?: boolean
  lspConnection?: LanguageServerConnection | null
  lspClient?: IdeLanguageClient | null
  lspUri?: string | null
  onOpenSource?(): void
  onStateChange?(state: unknown): void
}

/** One pane per open file. It works on the documents of the session, and owns nothing of them. */
export function useNativeFlowPane(input: NativePaneAdapterInput) {
  const [pane, setPane] = createSignal<NativePane | null>(null)
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null)
  const [flow, setFlow] = createSignal<FlowPane | null>(null)
  const props = () => input.props() as FlowProps
  const admission = createMemo(
    () => {
      const context = input.context()
      const session = input.session()
      const { documentKey, filePath, sourceResource: source, layoutResource: layout } = props()
      const kind = input.kind?.() ?? context?.tab.kind ?? session?.tab.kind
      const isReady = kind === 'flow' && !!context && documentKey === session?.tab.id
      const key = input.key()
      if (!isReady || !filePath || !source || !layout) return { key, session }
      const waiting = waitForText(source, key, input.retry)
      return { key, session, filePath, source, layout, waiting }
    },
    {
      equals: (a, b) =>
        a.key === b.key &&
        a.session === b.session &&
        a.source === b.source &&
        a.layout === b.layout &&
        a.waiting?.type === b.waiting?.type
    }
  )
  createEffect(admission, ({ key, session, filePath, source, layout, waiting }) => {
    if (!session || !filePath || !source || !layout) return
    if (waiting) {
      setPane(waiting)
      return () => setPane(null)
    }
    const isCurrent = () => input.isCurrent(session, key)
    const initial = untrack(props)
    const current = new FlowPane({
      filePath,
      source,
      layout,
      viewState: untrack(() => ({ ...props().viewState })),
      openSource: () => {
        if (isCurrent()) untrack(props).onOpenSource?.()
      },
      saveState: state => {
        if (isCurrent()) untrack(props).onStateChange?.(state)
      }
    })
    const services: FlowServices = {
      documentKey: initial.documentKey,
      filePath,
      commandForKey: jsonRowCommandForKey,
      codeOptions: (pointer, language) =>
        untrack(() => {
          const context = input.context()
          return {
            modelValue: '',
            language,
            documentKey: `${key}:field:${pointer}`,
            filePath,
            fontSize: context?.fontSize,
            tabSize: context?.tabSize,
            indentSpaces: context?.indentSpaces,
            lspClient: context?.lspClient,
            lspUri: context?.lspUri,
            lspFeatureMode: 'interactive'
          }
        })
    }
    setFlow(current)
    setHandle(current.handle)
    setPane({
      type: 'feature',
      renderer: 'flow',
      key,
      connectionId: Symbol('flow-pane'),
      model: { getSnapshot: () => current, subscribe: () => () => {}, commands: services }
    })
    return () => {
      void current.flush().catch(() => undefined)
      current.dispose()
      setFlow(null)
      setHandle(null)
      setPane(null)
    }
  })
  createEffect(
    () => {
      const { readonly, lspConnection, lspClient, lspUri } = props()
      return {
        current: flow(),
        isReadonly: readonly === true,
        server: { connection: lspConnection, client: lspClient, uri: lspUri }
      }
    },
    ({ current, isReadonly, server }) => {
      current?.setReadonly(isReadonly)
      current?.catalogs.connect(server)
    }
  )
  return { pane, handle }
}
