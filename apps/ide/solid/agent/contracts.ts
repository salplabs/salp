import type { GitTextureDiff } from '@salpland/ide-runtime/protocol'
import type { AgentEffort, AgentProviderId } from '@salpland/agent-host/protocol'
import type { OutcomePart } from '../../app/workbench/agent/outcomes'

export type AgentSettings = {
  provider: AgentProviderId
  model: string
  effort: AgentEffort
  models: Array<{ value: string; label: string }>
  efforts: AgentEffort[]
}
export type AgentReviewFile = {
  path: string
  action: 'created' | 'edited' | 'deleted'
  concept: string
  added: number
  removed: number
  /** Why it could not be kept. */
  error: string | null
  text: { before: string; after: string } | null
  texture: GitTextureDiff | null
  beforeSize: string
  afterSize: string
}
export type AgentReview = {
  id: string
  title: string
  groups: Array<{ id: string; title: string; kind: string; files: AgentReviewFile[] }>
  verification: {
    label: string
    detail: string
  }
  verificationRunning: boolean
  issues: string[]
}
export type AgentMessageView = {
  id: string
  role: 'user' | 'assistant'
  parts: OutcomePart[]
  /** How long a finished reply took. */
  elapsed: number | null
}
