import { paneRenderer, type PaneContribution } from '~/workbench/editor/paneRegistrations'
import { ServerCoordinateEditor } from './ServerCoordinateEditor'
import { useDocumentStudioPane } from '../../runtime/editor/remainders/useDocumentStudioPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { serverPreviewEditorDefinitions } from '~/features/serverPreview/serverPreviewEditorDefinitions'

const createPane = (input: Parameters<typeof useDocumentStudioPane>[0]) =>
  useDocumentStudioPane(
    input,
    ['server-entity-preview', 'server-block-preview'],
    'server-coordinate'
  )

const serverPreviewPanes: PaneContribution = {
  adapters: { 'server-entity-preview': createPane, 'server-block-preview': createPane },
  renderers: { 'server-coordinate': paneRenderer(ServerCoordinateEditor) }
}

export const serverPreviewFeatureContribution: IdeFeatureBody = {
  panes: serverPreviewPanes,
  editors: serverPreviewEditorDefinitions
}
