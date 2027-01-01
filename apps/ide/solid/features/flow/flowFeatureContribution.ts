import { paneRenderer, type PaneContribution } from '~/workbench/editor/paneRegistrations'
import { FlowEditor } from './FlowEditor'
import { useFlowPane } from '../../runtime/editor/flow/useFlowPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { flowEditorDefinition } from '~/features/flow/flowEditorDefinition'

const flowPanes: PaneContribution = {
  adapters: { flow: useFlowPane },
  renderers: { flow: paneRenderer(FlowEditor) }
}

export const flowFeatureContribution: IdeFeatureBody = {
  panes: flowPanes,
  editors: [flowEditorDefinition]
}
