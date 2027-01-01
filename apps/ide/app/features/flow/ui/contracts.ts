import type { FlowPane } from '../flowPane'
import type { JsonFormOptions } from '~/features/json-form/jsonForm'

/** What the forms of an editor need from the application around it. */
export type FlowServices = Pick<
  JsonFormOptions,
  'codeOptions' | 'commandForKey' | 'identity' | 'filePath'
>

export type FlowPaneModel = { pane: FlowPane; services: FlowServices }
