import { createFlowTab, type FlowEditorCapabilities } from './flowContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'
import type {
  EditorActionAdapter,
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import type {
  EditorPaneDefinition,
  EditorPaneRenderContext
} from '~/workbench/editor/editorRegistry'
import { flowControlGroups } from './flowControls'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { FLOW_LAYOUT_FILE } from '@salplabs/editor-flow'
import { acquireFlowResource, type FlowResource } from './flowEditorResource'
import { flowEditorViewState, type FlowEditorViewState } from './flowEditorState'
import { createFlowActionGroups } from './flowActions'

function documentResourcesFor(context: EditorPaneRenderContext): DocumentResource[] {
  return context.session.resources.filter(
    resource => resource.kind === 'document'
  ) as DocumentResource[]
}

export function createFlowSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'flow')
    throw new Error('Flow session factory received another tab kind.')
  const { sourceResource } = createSessionTools(context)
  return { resources: [acquireFlowResource(context.tab.path, context.resources, sourceResource)] }
}

export const flowActionAdapter: EditorActionAdapter<FlowEditorViewState> = {
  getState: viewState => flowEditorViewState(viewState),
  writeState: (viewState, state) => void Object.assign(viewState, state),
  createSettingsGroups: () => createFlowActionGroups(),
  createGroups: context =>
    createFlowActionGroups(context.pane?.capabilities?.flow as FlowEditorCapabilities | undefined)
}

export const flowEditorDefinition: EditorPaneDefinition = {
  type: 'flow',
  recovery: {
    restoreTab: stored => {
      const input = recoveryTabInput(stored)
      return input && typeof stored.documentId === 'string'
        ? createFlowTab({ ...input, documentId: stored.documentId })
        : null
    }
  },
  createViewState: () => ({ ...flowEditorViewState() }),
  createSession: createFlowSession,
  controls: flowControlGroups,
  actionAdapter: flowActionAdapter as EditorActionAdapter<unknown>,
  getProps: context => {
    const tab = context.tab.kind === 'flow' ? context.tab : null
    const flow = context.session.resources.find(
      (resource): resource is FlowResource =>
        resource.kind === 'collection' && resource.identity.startsWith('flow:')
    )
    const documents = documentResourcesFor(context)
    const source =
      flow?.sourceDocuments.value.source ??
      documents.find(resource => resource.sourcePaths?.some(path => path === tab?.path)) ??
      documents[0]
    const layout =
      flow?.sourceDocuments.value.layout ??
      documents.find(resource => resource.sourcePaths?.some(path => path === FLOW_LAYOUT_FILE))
    return {
      documentKey: tab?.id ?? '',
      viewState: context.viewState,
      sourceResource: source,
      layoutResource: layout,
      readonly: context.readonly,
      filePath: tab?.path ?? '',
      lspConnection: context.lspConnection,
      lspClient: context.lspClient,
      lspUri: context.lspUri,
      onOpenSource: tab?.path
        ? () => context.actions.emit({ type: 'open-source', path: tab.path })
        : undefined,
      onStateChange: (state: unknown) => context.actions.emit({ type: 'state-change', state })
    }
  }
}
