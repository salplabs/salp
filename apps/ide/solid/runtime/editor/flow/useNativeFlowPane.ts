import type { ControllerSide } from '../../../../app/features/flow/controllerFiles'
import type { ControllerLink } from '../../../../app/features/flow/controllerLinks'
import type { ModelPreviewContext } from '../../../../app/shared/preview/previewContext'
import type { ControllerFlowModel } from '../../../features/flow/ControllerFlow'
import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import { FlowPane } from '../../../../app/features/flow/flowPane'
import type { EditorPaneHandle } from '../../../../app/workbench/editor/editorRegistry'
import type { IdeLanguageClient } from '../../../../app/workbench/lsp/ideLanguageClient'
import type { DocumentResource } from '../../../../app/workbench/resources/editorResources'
import type { LanguageServerConnection } from '@salpland/ide-runtime/browser'
import type { FlowServices } from '../../../features/flow/contracts'
import type { NativePane } from '../../../editor/nativePane'
import type { NativePaneAdapterInput } from '../nativePaneInput'
import { waitForText } from '../waitForText'
import { codeOptionsOf } from '../json-form/codeOptions'
import { jsonRowCommandForKey } from '../json-form/rowCommands'

type FlowProps = {
  serverTimeline?: boolean
  controllerSide?: ControllerSide
  controllerFocus?: { id: string }
  project?: ModelPreviewContext | null
  onOpenFile?(link: ControllerLink): void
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
      if (!isReady || !filePath || !source || (!layout && !props().serverTimeline))
        return { key, session }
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
    if (!session || !filePath || !source) return
    if (waiting) {
      setPane(waiting)
      return () => setPane(null)
    }
    const isCurrent = () => input.isCurrent(session, key)
    const { controllerSide: side, serverTimeline } = untrack(props)
    if (!serverTimeline && !layout) return
    if (side || serverTimeline) {
      const model: ControllerFlowModel = {
        source,
        layout,
        side: serverTimeline ? 'timeline' : side!,
        get controllerFocus() {
          return props().controllerFocus
        },
        get readonly() {
          return !!props().readonly
        },
        get project() {
          return props().project
        },
        openSource: () => {
          if (isCurrent()) props().onOpenSource?.()
        },
        openFile: link => {
          if (isCurrent()) props().onOpenFile?.(link)
        }
      }
      setHandle({
        undo: () => !model.readonly && source.undo(),
        redo: () => !model.readonly && source.redo(),
        canUndo: () => !model.readonly && source.transactionEntries('undo').length > 0,
        canRedo: () => !model.readonly && source.transactionEntries('redo').length > 0,
        revert: () => source.revert(),
        focusEditor: () => model.focus?.()
      })
      setPane({
        type: 'feature',
        renderer: 'controller-flow',
        key,
        connectionId: Symbol('controller-flow'),
        model
      })
      return () => {
        setHandle(null)
        setPane(null)
      }
    }
    if (!layout) return
    const current = untrack(
      () =>
        new FlowPane({
          filePath,
          source,
          layout,
          viewState: { ...props().viewState },
          openSource: () => {
            if (isCurrent()) untrack(props).onOpenSource?.()
          },
          saveState: state => {
            if (isCurrent()) untrack(props).onStateChange?.(state)
          }
        })
    )
    const services: FlowServices = {
      identity: key,
      filePath,
      commandForKey: jsonRowCommandForKey,
      codeOptions: () => codeOptionsOf(input)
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
