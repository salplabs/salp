import { paneRenderer, type PaneContribution } from '~/workbench/editor/paneRegistrations'
import { ModelEditor } from './ModelEditor'
import { useModelPane } from '../../runtime/editor/model/useModelPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { modelEditorDefinitions } from '~/features/model/modelEditorDefinitions'
import { MODEL_PANEL_DESCRIPTORS } from '~/features/model/modelPanels'

const modelPanes: PaneContribution = {
  adapters: { 'model-edit': useModelPane, 'model-preview': useModelPane },
  renderers: { model: paneRenderer(ModelEditor) }
}

export const modelFeatureContribution: IdeFeatureBody = {
  panes: modelPanes,
  editors: modelEditorDefinitions,
  panels: () => MODEL_PANEL_DESCRIPTORS
}
