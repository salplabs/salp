import { type IdeModelPreviewTab, type IdeModelEditTab } from '../modelContracts'
import {
  type EditorSessionFactoryContext,
  type SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireLinkedFiles, linkedFilesOf } from '~/workbench/editor/linkedFiles'
import { acquireModelResource } from '../modelEditorResource'
import { supportsModelEdit } from '../modelKinds'
import { modelPreviewActionAdapter, modelPreviewControls } from '../modelPreviewControls'
import { modelActionAdapter } from '../modelActionAdapter'
import { previewResourceFor } from '~/workbench/editor/editorBindings'
import { type PaneContent, type PaneFor } from '~/workbench/editor/paneInput'
import { studioPane } from '~/workbench/studio/ui/studioPane'
import { type ModelPaneCallbacks, type ModelPaneModel } from './contracts'
import { editorParts } from '~/workbench/editor/defineEditor'
import { ModelEditor } from './ModelEditor'

export function createModelEditSetup(context: EditorSessionFactoryContext<IdeModelEditTab>) {
  const tab = context.tab
  const { previewResource, sourceResource, services } = createSessionTools(context)
  const handle = acquireModelResource(
    tab.path,
    tab.animationPath ?? null,
    context.resources,
    sourceResource,
    services.publishOverlay
  )
  const geometrySource = supportsModelEdit(tab.path) ? [sourceResource(tab.path)] : []
  return {
    resources: [
      handle,
      ...geometrySource,
      previewResource(context.tab.kind, context.tab.path),
      acquireLinkedFiles(context)
    ],
    context: services.contexts.model
  }
}

export function createModelPreviewSession(
  context: EditorSessionFactoryContext<IdeModelPreviewTab>
) {
  const { sourceResource, previewResource, services } = createSessionTools(context)
  return {
    resources: [
      sourceResource(context.tab.path),
      previewResource(context.tab.kind, context.tab.path)
    ],
    context: services.contexts.model
  }
}

export const modelPreviewSessionDefinition = {
  kind: 'model-preview',
  createViewState: () => ({
    cameraView: 'perspective',
    selectedGeometry: null,
    selectedTexture: null
  }),
  createSession: createModelPreviewSession,
  actionAdapter: modelPreviewActionAdapter,
  toolbarControls: modelPreviewControls
} satisfies SessionDefinition<IdeModelPreviewTab>

export const modelEditSessionDefinition = {
  kind: 'model-edit',
  createViewState: () => ({
    modelView: {
      tool: 'select',
      sidePanel: 'none',
      outlinerCollapsed: false,
      cameraView: 'perspective',
      snap: false,
      texturePath: null,
      animate: null
    }
  }),
  createSession: createModelEditSetup,
  actionAdapter: modelActionAdapter
} satisfies SessionDefinition<IdeModelEditTab>

/** The pane for models, which a preview only shows. */
export function modelPane(
  pane: PaneFor<typeof modelPreviewSessionDefinition | typeof modelEditSessionDefinition>
): PaneContent<ModelPaneModel> {
  const { session } = pane
  const studio = studioPane(pane, (): ReturnType<ModelPaneModel['props']> & ModelPaneCallbacks => {
    const { tab, readonly, actions } = pane.context()
    const edited = tab.kind === 'model-edit' ? tab : null
    return {
      path: tab.path,
      readonly,
      seedIdentifier: tab.seedIdentifier ?? null,
      context: session.context,
      files: edited && linkedFilesOf(session),
      previewResource: previewResourceFor(session),
      animationPath: edited?.animationPath ?? null,
      initialTool: edited?.initialTool ?? null,
      animateLaunchId: edited?.animateLaunchId ?? 0,
      focusPart: edited?.focusPart ?? null,
      footerHints: (edited && actions.footerHints) ?? null,
      onSelectionChange: state => pane.emit({ type: 'state-change', state }),
      onStateChange: state => pane.emit({ type: 'state-change', state }),
      onOpenWith: (openerId, path, options) =>
        pane.emit({ type: 'open-with', openerId, path, split: true, options }),
      onOpenPath: path => pane.emit({ type: 'open-path', path, preview: false })
    }
  })
  return {
    open: () => ({
      ...studio,
      kind: session.tab.kind,
      commands: {
        ...studio.commands,
        resource: () => session.resources.find(value => 'acceptsLaunch' in value)
      }
    })
  }
}

const pane = { createPane: modelPane, component: ModelEditor }

export const modelPreviewParts = editorParts({ session: modelPreviewSessionDefinition, ...pane })
export const modelEditParts = editorParts({ session: modelEditSessionDefinition, ...pane })
