import { createFlowTab, type FlowEditorCapabilities } from './flowContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'
import { hostErrorFromUnknown } from '@salpland/ide-runtime/protocol'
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
import { FLOW_LAYOUT_FILE } from '@salpland/editor-flow'
import { acquireFlowResource, type FlowResource } from './flowEditorResource'
import {
  flowEditorViewState,
  writeFlowEditorViewState,
  type FlowEditorViewState
} from './flowEditorState'
import { createFlowActionGroups } from './flowActions'

function documentResourcesFor(context: EditorPaneRenderContext): DocumentResource<unknown>[] {
  return context.session.resources.filter(
    resource => resource.kind === 'document'
  ) as DocumentResource<unknown>[]
}

export function createFlowSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'flow')
    throw new Error('Flow session factory received another tab kind.')
  const { sourceResource, parseJson, readExternalText } = createSessionTools(context)
  const readOptionalLayout = async () => {
    try {
      return await readExternalText(FLOW_LAYOUT_FILE)
    } catch (cause) {
      if (hostErrorFromUnknown(cause).code === 'not-found') return undefined
      throw cause
    }
  }
  const acquireDocument = (
    path: string,
    options?: {
      load?: () => Promise<string | undefined>
      revert?: () => Promise<string | undefined>
    }
  ) => sourceResource(path, 'json', parseJson, options?.load, options?.revert)
  return {
    resources: [
      acquireFlowResource(context.tab.path, context.resources, acquireDocument, readOptionalLayout)
    ]
  }
}

export const flowActionAdapter: EditorActionAdapter<FlowEditorViewState> = {
  getState: viewState => flowEditorViewState(viewState),
  writeState: (viewState, state) => writeFlowEditorViewState(viewState, state),
  createSettingsGroups: () => createFlowActionGroups({}),
  createGroups: (context, state) =>
    createFlowActionGroups(
      (context.pane?.capabilities?.flow ?? {}) as FlowEditorCapabilities,
      state.panelLayout,
      () => context.pane?.panels
    )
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
  createViewState: () => flowEditorViewState(),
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
      modelValue: source?.source.value ?? '',
      layoutValue: layout?.source.value ?? '{"version":1,"layouts":{}}\n',
      sourceResource: source,
      layoutResource: layout,
      flowResource: flow,
      readonly: context.readonly,
      filePath: tab?.path ?? '',
      lspConnection: context.lspConnection,
      lspWorkspace: context.lspWorkspace,
      lspUri: context.lspUri,
      parseJsonc: context.parseJsonc,
      onOpenSource: tab?.path
        ? () => context.actions.emit({ type: 'open-source', path: tab.path })
        : undefined,
      onStateChange: (state: unknown) => context.actions.emit({ type: 'state-change', state })
    }
  }
}
