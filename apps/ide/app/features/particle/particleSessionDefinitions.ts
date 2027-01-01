import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { createParticleEditSession, createParticlePreviewSession } from './particleSessions'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import { particlePreviewActions, particlePreviewSettingsActions } from './particlePreviewActions'
import { particleActionAdapter } from './particleActionAdapter'
import type { IdeParticlePreviewTab, IdeParticleEditTab } from './particleContracts'

export const particlePreviewSessionDefinition: SessionDefinition<IdeParticlePreviewTab> = {
  kind: 'particle-preview',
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
  createViewState: () => ({ cameraView: 'perspective', panels: null }),
  createSession: createParticleEditSession,
  actionAdapter: particleActionAdapter
}
