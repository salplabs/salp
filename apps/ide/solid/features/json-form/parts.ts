import { jsonFormSessionDefinition } from '~/features/json-form/jsonFormSessionDefinition'
import { editorParts } from '~/workbench/editor/defineEditor'
import { jsonFormPane } from './jsonFormPane'
import { JsonVisualEditor } from './JsonVisualEditor'

export const jsonFormParts = editorParts({
  session: jsonFormSessionDefinition,
  createPane: jsonFormPane,
  component: JsonVisualEditor
})
