import { paneRenderer, type PaneContribution } from '~/workbench/editor/paneRegistrations'
import { JsonVisualEditor } from './JsonVisualEditor'
import { useJsonPane } from '../../runtime/editor/json-form/useJsonPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { jsonFormEditorDefinition } from '~/features/json-form/jsonFormEditorDefinition'

const jsonFormPanes: PaneContribution = {
  adapters: { 'json-form': useJsonPane },
  renderers: { 'json-form': paneRenderer(JsonVisualEditor) }
}

export const jsonFormFeatureContribution: IdeFeatureBody = {
  panes: jsonFormPanes,
  editors: [jsonFormEditorDefinition]
}
