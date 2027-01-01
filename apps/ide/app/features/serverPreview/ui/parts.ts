import {
  type IdeServerPreviewTab,
  type IdeServerBlockPreviewTab,
  type IdeServerEntityPreviewTab
} from '../serverPreviewContracts'
import {
  type EditorSessionFactoryContext,
  type SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import {
  modelPreviewControls,
  modelPreviewActionAdapter
} from '~/features/model/modelPreviewControls'
import {
  createRuntimeLocalActionGroups,
  markGroupsRequiresEditorFocus
} from '~/workbench/editor/localActionSources'
import { serverPreviewActions, serverPreviewSettingsActions } from '../serverPreviewActions'
import { extractServerBlockOverlays } from '../serverBlockPreview'
import { extractServerEntityOverlays } from '../serverEntityPreview'
import { previewResourceFor } from '~/workbench/editor/editorBindings'
import { documentParts } from '~/workbench/studio/ui/documentEditor'
import { ServerCoordinateEditor, type ServerCoordinateProps } from './ServerCoordinateEditor'

export function createServerPreviewSession(
  context: EditorSessionFactoryContext<IdeServerPreviewTab>
) {
  const { previewResource, services } = createSessionTools(context)
  return {
    resources: [
      previewResource(context.tab.kind, context.tab.path, 'data'),
      previewResource(context.tab.kind, context.tab.path, 'viewer')
    ],
    context: services.contexts.model
  }
}

function serverPreviewDefinition<Tab extends IdeServerPreviewTab>(
  kind: Tab['kind']
): SessionDefinition<Tab, ReturnType<typeof createServerPreviewSession>> {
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

function serverParts<Tab extends IdeServerPreviewTab>(
  session: SessionDefinition<Tab, ReturnType<typeof createServerPreviewSession>>,
  shown: Pick<ServerCoordinateProps, 'extractor' | 'title' | 'description'>
) {
  return documentParts(session, {
    component: ServerCoordinateEditor,
    props: ({ tab, session }, emit): ServerCoordinateProps => ({
      path: tab.path,
      context: session.context,
      previewResource: previewResourceFor(session, ':data:'),
      viewerResource: previewResourceFor(session, ':viewer:'),
      ...shown,
      onSelectionChange: state => emit({ type: 'state-change', state })
    })
  })
}
export const serverEntityParts = serverParts(serverEntitySessionDefinition, {
  extractor: extractServerEntityOverlays,
  title: 'Server entity overlays',
  description:
    'Read-only coordinates from the behavior-pack JSON. They update as the source changes.'
})
export const serverBlockParts = serverParts(serverBlockSessionDefinition, {
  extractor: extractServerBlockOverlays,
  title: 'Server block overlays',
  description:
    'Read-only collision and selection boxes from the behavior-pack JSON. They update as the source changes.'
})
