import type { SolidJsonFormProps } from '../json-form/types'

/** What the forms of an editor need from the application around it. */
export type FlowServices = Pick<
  SolidJsonFormProps,
  'codeOptions' | 'commandForKey' | 'documentKey' | 'filePath'
>
