import { flowSessionDefinition } from '~/features/flow/flowSessionDefinition'
import { editorParts } from '~/workbench/editor/defineEditor'
import { FlowEditor } from './FlowEditor'
import { flowPane } from './flowPane'

export const flowParts = editorParts({
  session: flowSessionDefinition,
  createPane: flowPane,
  component: FlowEditor
})
