export type WorkflowChoice = 'save' | 'discard' | 'cancel' | 'create'
export type WorkflowRequest = {
  id: number
  kind: 'dirty' | 'close' | 'setup'
  title: string
  description: string
  busy: boolean
  allowSave: boolean
  files: readonly string[]
  count: number
}
