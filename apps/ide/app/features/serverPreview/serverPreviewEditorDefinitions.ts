import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import type { ModelPreviewContext } from '~/shared/preview/previewContext'
import type { ModelPreviewSelection } from '~/features/model/types'
import {
  modelPreviewControls,
  modelPreviewActionAdapter
} from '~/features/model/modelPreviewControls'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import type { EditorActionAdapter } from '~/workbench/editor/editorDefinitions'
import { serverPreviewActions, serverPreviewSettingsActions } from './serverPreviewActions'
import { createServerPreviewSession } from './serverPreviewSession'
import { extractServerBlockOverlays } from './serverBlockPreview'
import { extractServerEntityOverlays } from './serverEntityPreview'
import type { EditorPaneDefinition } from '~/workbench/editor/editorRegistry'
import { createServerBlockPreviewTab, createServerEntityPreviewTab } from './serverPreviewContracts'
import { recoveryTabInput } from '~/workbench/editor/editorTabRecovery'

type ServerPreviewKind = 'server-entity-preview' | 'server-block-preview'
function serverPreviewDefinition(
  type: ServerPreviewKind,
  extractor: typeof extractServerEntityOverlays | typeof extractServerBlockOverlays,
  title: string,
  description: string
): EditorPaneDefinition {
  return {
    type,
    recovery: {
      restoreTab: stored => {
        const input = recoveryTabInput(stored)
        if (!input) return null
        return type === 'server-block-preview'
          ? createServerBlockPreviewTab(input)
          : createServerEntityPreviewTab(input)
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
        ...markGroupsRequiresEditorFocus(serverPreviewActions(type, context.onReloadPreview)),
        ...createRuntimeLocalActionGroups(context)
      ],
      createSettingsGroups: () => serverPreviewSettingsActions(type)
    } as EditorActionAdapter<unknown>,
    toolbarControls: modelPreviewControls,
    getProps: context => ({
      path: context.tab.kind === type ? context.tab.path : '',
      context: editorSessionContext<ModelPreviewContext>(context.session),
      previewResource: context.session.resources.find(
        resource => resource.kind === 'preview' && resource.identity.includes(':data:')
      ),
      viewerResource: context.session.resources.find(
        resource => resource.kind === 'preview' && resource.identity.includes(':viewer:')
      ),
      class: 'h-full min-h-0',
      extractor,
      title,
      description,
      onSelectionChange: (selection: ModelPreviewSelection | null) =>
        context.actions.emit({ type: 'state-change', state: selection })
    })
  }
}

export const serverPreviewEditorDefinitions: EditorPaneDefinition[] = [
  serverPreviewDefinition(
    'server-entity-preview',
    extractServerEntityOverlays,
    'Server entity overlays',
    'Read-only coordinates from the behavior-pack JSON. They update as the source changes.'
  ),
  serverPreviewDefinition(
    'server-block-preview',
    extractServerBlockOverlays,
    'Server block overlays',
    'Read-only collision and selection boxes from the behavior-pack JSON. They update as the source changes.'
  )
]
