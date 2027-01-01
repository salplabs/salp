import type { FlowPane } from '../../../app/features/flow/flowPane'
import type { JsonFormOptions } from '../../../app/features/json-form/jsonForm'

/** What the forms of an editor need from the application around it. */
export type FlowServices = Pick<
  JsonFormOptions,
  'codeOptions' | 'commandForKey' | 'identity' | 'filePath'
>

export type FlowPaneModel = { pane: FlowPane; services: FlowServices }
