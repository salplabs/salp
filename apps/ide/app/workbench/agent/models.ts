import type { AgentEffort, AgentProviderId } from '@salpland/agent-host/protocol'

type AgentModelChoice = {
  id: string
  label: string
  description: string
}

/** Aliases Claude Code resolves. Full model ids still work through the custom field. */
const CLAUDE_MODELS: readonly AgentModelChoice[] = [
  { id: 'sonnet', label: 'Sonnet', description: 'Daily coding' },
  { id: 'opus', label: 'Opus', description: 'Complex reasoning' },
  { id: 'fable', label: 'Fable', description: 'Longest tasks' },
  { id: 'best', label: 'Best', description: 'Fable when available, otherwise Opus' },
  { id: 'haiku', label: 'Haiku', description: 'Fast answers' }
]

/** Models Codex currently recommends. A custom id is passed through with `--model`. */
const CODEX_MODELS: readonly AgentModelChoice[] = [
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', description: 'Complex coding' },
  { id: 'gpt-6-sol', label: 'GPT-6 Sol', description: 'Previous Sol' },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra', description: 'Hardest multi-step work' },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', description: 'Focused, repeatable tasks' }
]

const CLAUDE_EFFORTS: readonly AgentEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']
const CODEX_EFFORTS: readonly AgentEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

export function modelsFor(provider: AgentProviderId): readonly AgentModelChoice[] {
  return provider === 'claude' ? CLAUDE_MODELS : CODEX_MODELS
}

export function defaultModel(provider: AgentProviderId): string {
  return modelsFor(provider)[0]?.id ?? 'sonnet'
}

/** What reads a request and hands it on needs speed more than depth. */
export function deskModel(provider: AgentProviderId, available: readonly { id: string }[]): string {
  const fast = provider === 'claude' ? 'haiku' : 'gpt-6-luna'
  return available.some(model => model.id === fast)
    ? fast
    : (available[0]?.id ?? defaultModel(provider))
}

export function effortsFor(provider: AgentProviderId): readonly AgentEffort[] {
  return provider === 'claude' ? CLAUDE_EFFORTS : CODEX_EFFORTS
}

const EFFORT_LABELS: Record<AgentEffort, string> = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max'
}

export function effortLabel(effort: AgentEffort): string {
  return EFFORT_LABELS[effort]
}

export function defaultEffort(provider: AgentProviderId): AgentEffort {
  return provider === 'claude' ? 'medium' : 'medium'
}

export function providerLabel(provider: AgentProviderId): string {
  return provider === 'claude' ? 'Claude Code' : 'Codex'
}

export function modelLabel(provider: AgentProviderId, model: string): string {
  return modelsFor(provider).find(entry => entry.id === model)?.label ?? model
}
