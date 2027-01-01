import { extractServerBlockOverlays } from '~/features/serverPreview/serverBlockPreview'
import { extractServerEntityOverlays } from '~/features/serverPreview/serverEntityPreview'
import type { IdeServerPreviewTab } from '~/features/serverPreview/serverPreviewContracts'
import {
  serverBlockSessionDefinition,
  serverEntitySessionDefinition
} from '~/features/serverPreview/serverPreviewSessionDefinitions'
import { editorParts } from '~/workbench/editor/defineEditor'
import { previewResourceFor } from '~/workbench/editor/editorBindings'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import type { SessionPane } from '~/workbench/editor/paneInput'
import { documentStudioPane } from '../../studio/ui/documentStudioPane'
import { ServerCoordinateEditor, type ServerCoordinateProps } from './ServerCoordinateEditor'

const serverPane = (
  pane: SessionPane<IdeServerPreviewTab>,
  shown: Pick<ServerCoordinateProps, 'extractor' | 'title' | 'description'>
) =>
  documentStudioPane(pane, (): ServerCoordinateProps => {
    const { tab, session } = pane.context()
    return {
      path: tab.path,
      context: editorSessionContext(session),
      previewResource: previewResourceFor(session, ':data:'),
      viewerResource: previewResourceFor(session, ':viewer:'),
      ...shown,
      onSelectionChange: state => pane.emit({ type: 'state-change', state })
    }
  })

export const serverEntityParts = editorParts({
  session: serverEntitySessionDefinition,
  createPane: pane =>
    serverPane(pane, {
      extractor: extractServerEntityOverlays,
      title: 'Server entity overlays',
      description:
        'Read-only coordinates from the behavior-pack JSON. They update as the source changes.'
    }),
  component: ServerCoordinateEditor
})
export const serverBlockParts = editorParts({
  session: serverBlockSessionDefinition,
  createPane: pane =>
    serverPane(pane, {
      extractor: extractServerBlockOverlays,
      title: 'Server block overlays',
      description:
        'Read-only collision and selection boxes from the behavior-pack JSON. They update as the source changes.'
    }),
  component: ServerCoordinateEditor
})
