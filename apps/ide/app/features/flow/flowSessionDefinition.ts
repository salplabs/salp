import type { FlowEditorCapabilities, IdeFlowTab } from './flowContracts'
import type {
  EditorActionAdapter,
  EditorSessionFactoryContext,
  EditorSessionSetup,
  SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { flowControlGroups } from './flowControls'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireFlowResource } from './flowEditorResource'
import { flowEditorViewState, type FlowEditorViewState } from './flowEditorState'
import { createFlowActionGroups } from './flowActions'

export function createFlowSession(
  context: EditorSessionFactoryContext<IdeFlowTab>
): EditorSessionSetup {
  const { sourceResource } = createSessionTools(context)
  return { resources: [acquireFlowResource(context.tab.path, context.resources, sourceResource)] }
}

export const flowActionAdapter: EditorActionAdapter<FlowEditorViewState> = {
  getState: viewState => flowEditorViewState(viewState),
  writeState: (viewState, state) => void Object.assign(viewState, state),
  createSettingsGroups: () => createFlowActionGroups(),
  createGroups: context =>
    createFlowActionGroups(
      context.pane?.()?.capabilities?.flow as FlowEditorCapabilities | undefined
    )
}

export const flowSessionDefinition: SessionDefinition<IdeFlowTab> = {
  kind: 'flow',
  createViewState: () => ({ ...flowEditorViewState() }),
  createSession: createFlowSession,
  controls: flowControlGroups,
  actionAdapter: flowActionAdapter
}
