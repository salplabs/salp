import {
  nativeRenderer,
  type NativeEditorContribution
} from '../../../solid/editor/nativeRegistrations'
import { ModelEditor } from '../../../solid/features/model/ModelEditor'
import { useNativeModelPane } from '../../../solid/runtime/editor/model/useNativeModelPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { modelEditorDefinitions } from './modelEditorDefinitions'
import { MODEL_PANEL_DESCRIPTORS } from './modelPanels'

const modelNativeEditors: NativeEditorContribution = {
  adapters: { 'model-edit': useNativeModelPane, 'model-preview': useNativeModelPane },
  renderers: { model: nativeRenderer(ModelEditor) }
}

/** Full Model Studio contribution — pulls `@salpland/editor-model` via sessions/adapters. */
export const modelFeatureContribution: IdeFeatureBody = {
  native: modelNativeEditors,
  editors: modelEditorDefinitions,
  panels: () => MODEL_PANEL_DESCRIPTORS
}
