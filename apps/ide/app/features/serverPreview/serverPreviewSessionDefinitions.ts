import {
  modelPreviewControls,
  modelPreviewActionAdapter
} from '~/features/model/modelPreviewControls'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { serverPreviewActions, serverPreviewSettingsActions } from './serverPreviewActions'
import { createServerPreviewSession } from './serverPreviewSession'
import {
  createServerBlockPreviewTab,
  createServerEntityPreviewTab,
  type IdeServerPreviewTab
} from './serverPreviewContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'

function serverPreviewDefinition<Tab extends IdeServerPreviewTab>(
  kind: Tab['kind'],
  createTab: (input: { id: string; path: string }) => Tab
): SessionDefinition<Tab> {
  return {
    kind,
    recovery: {
      restoreTab: stored => {
        const input = recoveryTabInput(stored)
        return input && createTab(input)
      }
    },
    createViewState: () => ({
      cameraView: 'perspective',
      selectedGeometry: null,
      selectedTexture: null
    }),
    createSession: createServerPreviewSession,
    actionAdapter: {
      ...modelPreviewActionAdapter,
      createGroups: context => [
        ...markGroupsRequiresEditorFocus(serverPreviewActions(kind, context.onReloadPreview)),
        ...createRuntimeLocalActionGroups(context)
      ],
      createSettingsGroups: () => serverPreviewSettingsActions(kind)
    },
    toolbarControls: modelPreviewControls
  }
}

export const serverEntitySessionDefinition = serverPreviewDefinition(
  'server-entity-preview',
  createServerEntityPreviewTab
)

export const serverBlockSessionDefinition = serverPreviewDefinition(
  'server-block-preview',
  createServerBlockPreviewTab
)
