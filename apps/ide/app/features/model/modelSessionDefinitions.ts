import { modelPreviewActionAdapter, modelPreviewControls } from './modelPreviewControls'
import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { createModelEditSetup, createModelPreviewSession } from './modelSessions'
import { modelActionAdapter } from './modelActionAdapter'
import type { IdeModelEditTab, IdeModelPreviewTab } from './modelContracts'

export const modelPreviewSessionDefinition: SessionDefinition<IdeModelPreviewTab> = {
  kind: 'model-preview',
  createViewState: () => ({
    cameraView: 'perspective',
    selectedGeometry: null,
    selectedTexture: null
  }),
  createSession: createModelPreviewSession,
  actionAdapter: modelPreviewActionAdapter,
  toolbarControls: modelPreviewControls
}

export const modelEditSessionDefinition: SessionDefinition<IdeModelEditTab> = {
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
}
