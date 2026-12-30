import { ControllerFlow } from '../../../solid/features/flow/ControllerFlow'
import {
  nativeRenderer,
  type NativeEditorContribution
} from '../../../solid/editor/nativeRegistrations'
import { FlowEditor } from '../../../solid/features/flow/FlowEditor'
import { useNativeFlowPane } from '../../../solid/runtime/editor/flow/useNativeFlowPane'
import type { IdeFeatureBody } from '~/workbench/editor/ideFeatureCatalog'
import { flowEditorDefinition } from './flowEditorDefinition'

const flowNativeEditors: NativeEditorContribution = {
  adapters: { flow: useNativeFlowPane },
  renderers: { 'controller-flow': nativeRenderer(ControllerFlow), flow: nativeRenderer(FlowEditor) }
}

/** Full Flow contribution — editor definition pulls `@salpland/editor-flow` models. */
export const flowFeatureContribution: IdeFeatureBody = {
  native: flowNativeEditors,
  editors: [flowEditorDefinition]
}
