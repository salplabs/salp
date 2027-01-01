export type WorkflowChoice = 'save' | 'discard' | 'cancel' | 'create'
export type WorkflowRequest = {
  id: number
  kind: 'unsaved' | 'setup'
  title: string
  description: string
  busy: boolean
  allowSave: boolean
  files: readonly string[]
  /** The dialog stays open while an answer is carried out, and for another try if it fails. */
  staysOpen: boolean
}
