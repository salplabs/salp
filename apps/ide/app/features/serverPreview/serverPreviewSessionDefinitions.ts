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
import type {
  IdeServerBlockPreviewTab,
  IdeServerEntityPreviewTab,
  IdeServerPreviewTab
} from './serverPreviewContracts'

function serverPreviewDefinition<Tab extends IdeServerPreviewTab>(
  kind: Tab['kind']
): SessionDefinition<Tab> {
  return {
    kind,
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

export const serverEntitySessionDefinition =
  serverPreviewDefinition<IdeServerEntityPreviewTab>('server-entity-preview')

export const serverBlockSessionDefinition =
  serverPreviewDefinition<IdeServerBlockPreviewTab>('server-block-preview')
