import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { createParticleEditSession, createParticlePreviewSession } from './particleSessions'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import { particlePreviewActions, particlePreviewSettingsActions } from './particlePreviewActions'
import { particleActionAdapter } from './particleActionAdapter'
import {
  createParticleEditTab,
  createParticlePreviewTab,
  type IdeParticlePreviewTab,
  type IdeParticleEditTab
} from './particleContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'

export const particlePreviewSessionDefinition: SessionDefinition<IdeParticlePreviewTab> = {
  kind: 'particle-preview',
  recovery: {
    restoreTab: stored => {
      const input = recoveryTabInput(stored)
      return input ? createParticlePreviewTab(input) : null
    }
  },
  createViewState: () => ({ cameraView: 'perspective' }),
  createSession: createParticlePreviewSession,
  actionAdapter: {
    getState: () => ({}),
    writeState: () => undefined,
    createGroups: context => [
      ...markGroupsRequiresEditorFocus(particlePreviewActions(context.onReloadPreview)),
      ...createRuntimeLocalActionGroups(context)
    ],
    createSettingsGroups: () => particlePreviewSettingsActions()
  }
}

export const particleEditSessionDefinition: SessionDefinition<IdeParticleEditTab> = {
  kind: 'particle-edit',
  recovery: {
    restoreTab: stored => {
      const input = recoveryTabInput(stored)
      return input ? createParticleEditTab(input) : null
    }
  },
  createViewState: () => ({ cameraView: 'perspective', panels: null }),
  createSession: createParticleEditSession,
  actionAdapter: particleActionAdapter
}
