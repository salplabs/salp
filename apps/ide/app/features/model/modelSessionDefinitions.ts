import { modelPreviewActionAdapter, modelPreviewControls } from './modelPreviewControls'
import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { createModelEditSetup, createModelPreviewSession } from './modelSessions'
import { modelActionAdapter } from './modelActionAdapter'
import {
  createModelEditTab,
  createModelPreviewTab,
  type IdeModelEditTab,
  type IdeModelPreviewTab
} from './modelContracts'
import { isRecoveryPath, recoveryTabInput } from '~/workbench/editor/editorTabRecovery'

export const modelPreviewSessionDefinition: SessionDefinition<IdeModelPreviewTab> = {
  kind: 'model-preview',
  recovery: {
    serializeTab: tab => ({ seedIdentifier: tab.seedIdentifier ?? null }),
    restoreTab: stored => {
      const input = recoveryTabInput(stored)
      return input
        ? createModelPreviewTab({
            ...input,
            seedIdentifier: typeof stored.seedIdentifier === 'string' ? stored.seedIdentifier : null
          })
        : null
    }
  },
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
  recovery: {
    serializeTab: tab => ({
      seedIdentifier: tab.seedIdentifier ?? null,
      animationPath: tab.animationPath ?? null,
      initialTool: tab.animationPath ? 'animate' : null
    }),
    restoreTab: stored => {
      const input = recoveryTabInput(stored)
      if (!input) return null
      return createModelEditTab({
        ...input,
        seedIdentifier: typeof stored.seedIdentifier === 'string' ? stored.seedIdentifier : null,
        animationPath: isRecoveryPath(stored.animationPath) ? stored.animationPath : null,
        initialTool: stored.initialTool === 'animate' ? 'animate' : null,
        animateLaunchId:
          typeof stored.animateLaunchId === 'number' && Number.isFinite(stored.animateLaunchId)
            ? stored.animateLaunchId
            : undefined
      })
    }
  },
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
