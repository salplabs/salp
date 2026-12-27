import {
  nativeRenderer,
  type NativeEditorContribution
} from '../../../solid/editor/nativeRegistrations'
import { ServerCoordinateEditor } from '../../../solid/features/serverPreview/ServerCoordinateEditor'
import { useCanonicalFeaturePane } from '../../../solid/runtime/editor/remainders/useCanonicalFeaturePane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { serverPreviewEditorDefinitions } from './serverPreviewEditorDefinitions'

const createPane = (input: Parameters<typeof useCanonicalFeaturePane>[0]) =>
  useCanonicalFeaturePane(
    input,
    ['server-entity-preview', 'server-block-preview'],
    'server-coordinate'
  )

const serverPreviewNativeEditors: NativeEditorContribution = {
  adapters: { 'server-entity-preview': createPane, 'server-block-preview': createPane },
  renderers: { 'server-coordinate': nativeRenderer(ServerCoordinateEditor) }
}

export const serverPreviewFeatureContribution: IdeFeatureBody = {
  native: serverPreviewNativeEditors,
  editors: serverPreviewEditorDefinitions
}
