import {
  modelEditSessionDefinition,
  modelPreviewSessionDefinition
} from '~/features/model/modelSessionDefinitions'
import { editorParts } from '~/workbench/editor/defineEditor'
import { ModelEditor } from './ModelEditor'
import { modelPane } from './modelPane'

const pane = { createPane: modelPane, component: ModelEditor }

export const modelPreviewParts = editorParts({ session: modelPreviewSessionDefinition, ...pane })
export const modelEditParts = editorParts({ session: modelEditSessionDefinition, ...pane })
