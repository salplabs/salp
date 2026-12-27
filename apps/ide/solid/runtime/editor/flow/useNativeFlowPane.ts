import { createEffect, createMemo, createSignal, getOwner, untrack } from '@solidjs/signals'
import { flowInputsEqual } from '../../../../app/features/flow/runtime/runtime'
import { createLifetime } from '../../../../app/runtime/owner'
import { editorPanelCacheForSession } from '../../../../app/workbench/panels/editorPanelLayoutCache'
import type { EditorPaneHandle } from '../../../../app/workbench/editor/editorRegistry'
import type { FlowEditorWorkspaceProps } from '../../../../app/features/flow/runtime/contracts'
import type { NativeFeaturePane } from '../../../editor/nativePane'
import type { NativePaneAdapterInput } from '../nativePaneInput'
import { createFlowNativeModel } from '../../../features/flow/model/model'
import { jsonRowCommandForKey } from '../json-form/rowCommands'
/** A native view lifetime borrows a coherently admitted session and resources. */
export function useNativeFlowPane(input: NativePaneAdapterInput) {
  const [pane, setPane] = createSignal<NativeFeaturePane | null>(null)
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null)
  const parent = getOwner()
  const admission = createMemo(
    () => {
      const key = input.key(),
        session = input.session(),
        context = input.context(),
        props = input.props()
      const kind = input.kind?.() ?? context?.tab.kind ?? session?.tab.kind
      const ready =
        !!context &&
        props.documentKey === session?.tab.id &&
        !!props.filePath &&
        !!props.sourceResource &&
        !!props.layoutResource
      return { key, session, kind, ready, props }
    },
    {
      equals: (a, b) =>
        a.key === b.key && a.session === b.session && a.kind === b.kind && a.ready === b.ready
    }
  )
  createEffect(admission, ({ key, session, kind, ready, props: initial }) => {
    setPane(null)
    setHandle(null)
    if (!session || kind !== 'flow' || !ready) return
    const lifetime = createLifetime(parent)
    let disposed = false
    const current = () => !disposed && input.isCurrent(session, key)
    const source = initial.sourceResource as FlowEditorWorkspaceProps['sourceResource']
    const layout = initial.layoutResource as FlowEditorWorkspaceProps['layoutResource']
    const retained = new Map(
      ['filePath', 'documentKey', 'viewState', 'onStateChange', 'onOpenSource'].map(name => [
        name,
        initial[name]
      ])
    )
    retained.set('sourceResource', source)
    retained.set('layoutResource', layout)
    retained.set('panelCache', editorPanelCacheForSession(session))
    // Native memo equality cuts canonical toolbar/view-state feedback at the
    // service facts this controller actually consumes.
    const facts = lifetime.run(() =>
      createMemo(
        () => {
          const incoming = input.props()
          return {
            modelValue: source?.read().source ?? incoming.modelValue,
            layoutValue: layout?.read().source ?? incoming.layoutValue,
            readonly: incoming.readonly,
            parseJsonc: incoming.parseJsonc,
            lspConnection: incoming.lspConnection,
            lspWorkspace: incoming.lspWorkspace,
            lspUri: incoming.lspUri
          }
        },
        { equals: flowInputsEqual }
      )
    )
    const props = new Proxy({} as FlowEditorWorkspaceProps, {
      get(_target, name) {
        if (retained.has(name as string)) return retained.get(name as string)
        return Reflect.get(facts(), name)
      }
    })
    const native = lifetime.run(() =>
      createFlowNativeModel(
        props,
        current,
        (pointer, language) =>
          untrack(() => {
            const context = input.context()
            return {
              modelValue: '',
              language,
              boundToDocumentResource: false,
              documentKey: `${key}:field:${pointer}`,
              filePath: props.filePath,
              colorMode: context?.colorMode,
              theme: context?.theme,
              fontSize: context?.fontSize,
              tabSize: context?.tabSize,
              indentSpaces: context?.indentSpaces,
              lspClient: context?.lspClient,
              lspUri: context?.lspUri,
              lspFeatureMode: 'interactive'
            }
          }),
        jsonRowCommandForKey
      )
    )
    const panels = native.controller.panelLayout
    session.panels = panels
    setHandle(native.handle)
    setPane({
      type: 'feature',
      renderer: 'flow',
      key,
      connectionId: Symbol('flow-pane'),
      model: native.model
    })
    return () => {
      disposed = true
      lifetime.dispose()
      if (session.panels === panels) delete session.panels
    }
  })
  return { pane, handle }
}
