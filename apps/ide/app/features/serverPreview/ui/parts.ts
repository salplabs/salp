import { extractServerBlockOverlays } from '../serverBlockPreview'
import { extractServerEntityOverlays } from '../serverEntityPreview'
import type { IdeServerPreviewTab } from '../serverPreviewContracts'
import {
  serverBlockSessionDefinition,
  serverEntitySessionDefinition
} from '../serverPreviewSessionDefinitions'
import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { previewResourceFor } from '~/workbench/editor/editorBindings'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import { documentParts } from '~/workbench/studio/ui/documentEditor'
import { ServerCoordinateEditor, type ServerCoordinateProps } from './ServerCoordinateEditor'

function serverParts<Tab extends IdeServerPreviewTab>(
  session: SessionDefinition<Tab>,
  shown: Pick<ServerCoordinateProps, 'extractor' | 'title' | 'description'>
) {
  return documentParts(session, {
    component: ServerCoordinateEditor,
    props: ({ tab, session }, emit): ServerCoordinateProps => ({
      path: tab.path,
      context: editorSessionContext(session),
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
