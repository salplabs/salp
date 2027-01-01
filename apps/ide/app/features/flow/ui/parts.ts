import { type IdeFlowTab } from '../flowContracts'
import {
  type EditorActionAdapter,
  type EditorSessionFactoryContext,
  type SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { flowControlGroups } from '../flowControls'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireFlowResource } from '../flowEditorResource'
import { flowEditorViewState, type FlowEditorViewState } from '../flowEditorState'
import { createFlowActionGroups } from '../flowActions'
import { createEffect, onCleanup } from '@solidjs/signals'
import { FlowPane } from '../flowPane'
import { type PaneContent, type PaneFor } from '~/workbench/editor/paneInput'
import { waitForText } from '~/workbench/codeEditor/waitForText'
import { codeOptionsOf } from '~/features/json-form/ui/codeOptions'
import { jsonRowCommandForKey } from '~/features/json-form/ui/rowCommands'
import { type FlowPaneModel } from './contracts'
import { editorParts } from '~/workbench/editor/defineEditor'
import { FlowEditor } from './FlowEditor'

export function createFlowSession(context: EditorSessionFactoryContext<IdeFlowTab>) {
  const { sourceResource } = createSessionTools(context)
  return { resources: [acquireFlowResource(context.tab.path, context.resources, sourceResource)] }
}

export const flowActionAdapter: EditorActionAdapter<FlowEditorViewState> = {
  getState: viewState => flowEditorViewState(viewState),
  writeState: (viewState, state) => void Object.assign(viewState, state),
  createSettingsGroups: () => createFlowActionGroups(),
  createGroups: context => createFlowActionGroups(context.pane?.()?.capabilities?.flow)
}

export const flowSessionDefinition = {
  kind: 'flow',
  createViewState: () => ({ ...flowEditorViewState() }),
  createSession: createFlowSession,
  controls: flowControlGroups,
  actionAdapter: flowActionAdapter
} satisfies SessionDefinition<IdeFlowTab>

/** The pane for entity flows. It works on the documents of the session, and owns nothing of them. */
export function flowPane(pane: PaneFor<typeof flowSessionDefinition>): PaneContent<FlowPaneModel> {
  const { session, key } = pane
  const { path: filePath } = session.tab
  const { source, layout } = session.resources[0]!.sourceDocuments.value
  return {
    isReady: () => waitForText(source, key) ?? true,
    open() {
      const flow = new FlowPane({
        filePath,
        source,
        layout,
        viewState: { ...session.viewState },
        openSource: () => pane.emit({ type: 'open-source', path: filePath }),
        saveState: state => pane.emit({ type: 'state-change', state })
      })
      pane.connect(flow.handle)
      onCleanup(() => {
        void flow.files.flush().catch(() => undefined)
        flow.dispose()
      })
      createEffect(pane.context, ({ readonly, lspConnection, lspClient, lspUri }) => {
        flow.setReadonly(readonly)
        flow.catalogs.connect({ connection: lspConnection, client: lspClient, uri: lspUri })
      })
      return {
        pane: flow,
        services: {
          identity: key,
          filePath,
          commandForKey: jsonRowCommandForKey,
          codeOptions: () => codeOptionsOf(pane)
        }
      }
    }
  }
}

export const flowParts = editorParts({
  session: flowSessionDefinition,
  createPane: flowPane,
  component: FlowEditor
})
