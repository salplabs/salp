import {
  nativeRenderer,
  type NativeEditorContribution
} from '../../../solid/editor/nativeRegistrations'
import { JsonVisualEditor } from '../../../solid/features/json-form/JsonVisualEditor'
import { useNativeJsonPane } from '../../../solid/runtime/editor/json-form/useNativeJsonPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { jsonFormEditorDefinition } from './jsonFormEditorDefinition'

const jsonFormNativeEditors: NativeEditorContribution = {
  adapters: { 'json-form': useNativeJsonPane },
  renderers: { 'json-form': nativeRenderer(JsonVisualEditor) }
}

/** Full json-form contribution — editors pull Visual Editor session/action graph. */
export const jsonFormFeatureContribution: IdeFeatureBody = {
  native: jsonFormNativeEditors,
  editors: [jsonFormEditorDefinition]
}
