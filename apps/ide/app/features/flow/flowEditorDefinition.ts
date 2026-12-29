import type { ControllerLink } from './controllerLinks'
import { CONTROLLER_LAYOUT } from '../shared/controllerLayout'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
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
import { flowEditorViewState, type FlowEditorViewState } from './flowEditorState'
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
  if (context.tab.serverTimeline)
    return { resources: [sourceResource(context.tab.path, 'json', parseJson)] }
  const layoutPath = context.tab.controllerSide ? CONTROLLER_LAYOUT : FLOW_LAYOUT_FILE
  const readOptionalLayout = async () => {
    try {
      return await readExternalText(layoutPath)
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
    // The graph reads the text itself, edit by edit, so nobody has to parse the whole file for it.
  ) => sourceResource(path, 'json', parseJson, options?.load, options?.revert, false, true)
  return {
    context: () => context.services.getContext?.('model'),
    resources: [
      acquireFlowResource(
        context.tab.path,
        context.resources,
        acquireDocument,
        readOptionalLayout,
        layoutPath
      )
    ]
  }
}

export const flowActionAdapter: EditorActionAdapter<FlowEditorViewState> = {
  getState: viewState => flowEditorViewState(viewState),
  writeState: (viewState, state) => void Object.assign(viewState, state),
  createSettingsGroups: () => createFlowActionGroups(),
  createGroups: context =>
    context.session.tab.kind === 'flow' &&
    (context.session.tab.controllerSide || context.session.tab.serverTimeline)
      ? []
      : createFlowActionGroups(
          context.pane?.capabilities?.flow as FlowEditorCapabilities | undefined
        )
}

export const flowEditorDefinition: EditorPaneDefinition = {
  type: 'flow',
  recovery: {
    restoreTab: stored => {
      const input = recoveryTabInput(stored)
      return input && typeof stored.documentId === 'string'
        ? createFlowTab({
            ...input,
            documentId: stored.documentId,
            serverTimeline: stored.serverTimeline === true,
            controllerSide:
              stored.controllerSide === 'client' || stored.controllerSide === 'server'
                ? stored.controllerSide
                : undefined
          })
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
      controllerSide: tab?.controllerSide,
      serverTimeline: tab?.serverTimeline,
      controllerFocus: tab?.controllerFocus,
      project: tab?.controllerSide
        ? editorSessionContext<ModelPreviewContext>(context.session)
        : null,
      onOpenFile: ({ path, openerId, focusPart }: ControllerLink) =>
        context.actions.emit({
          type: 'open-with',
          path,
          openerId,
          options: focusPart ? { focusPart } : undefined
        }),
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
