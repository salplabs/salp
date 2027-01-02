import type { AgentEffort, AgentProviderId } from '@salplabs/agent-host/protocol'

type AgentModelChoice = {
  id: string
  label: string
  description: string
}

type ModelList = readonly [AgentModelChoice, ...AgentModelChoice[]]

/** Aliases Claude Code resolves. Full model ids still work through the custom field. */
const CLAUDE_MODELS: ModelList = [
  { id: 'sonnet', label: 'Sonnet', description: 'Daily coding' },
  { id: 'opus', label: 'Opus', description: 'Complex reasoning' },
  { id: 'fable', label: 'Fable', description: 'Longest tasks' },
  { id: 'best', label: 'Best', description: 'Fable when available, otherwise Opus' },
  { id: 'haiku', label: 'Haiku', description: 'Fast answers' }
]

/** Models Codex currently recommends. A custom id is passed through with `--model`. */
const CODEX_MODELS: ModelList = [
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', description: 'Complex coding' },
  { id: 'gpt-6-sol', label: 'GPT-6 Sol', description: 'Previous Sol' },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra', description: 'Hardest multi-step work' },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', description: 'Focused, repeatable tasks' }
]

export const DEFAULT_EFFORT: AgentEffort = 'medium'

export const PROGRAMS = {
  claude: {
    models: CLAUDE_MODELS,
    fast: 'haiku',
    login: 'claude auth login',
    account: 'Claude',
    suggestions: true
  },
  codex: {
    models: CODEX_MODELS,
    fast: 'gpt-6-luna',
    login: 'codex login',
    account: 'ChatGPT',
    suggestions: false
  }
} satisfies Record<
  AgentProviderId,
  {
    models: ModelList
    fast: string
    login: string
    account: string
    suggestions: boolean
  }
>

export function defaultModel(provider: AgentProviderId): string {
  return PROGRAMS[provider].models[0].id
}

/** What reads a request and hands it on needs speed more than depth. */
export function deskModel(provider: AgentProviderId, available: readonly { id: string }[]): string {
  const { fast } = PROGRAMS[provider]
  return available.some(model => model.id === fast)
    ? fast
    : (available[0]?.id ?? defaultModel(provider))
}

const EFFORT_LABELS: Record<AgentEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max'
}

export function effortLabel(effort: AgentEffort): string {
  return EFFORT_LABELS[effort]
}

export function modelLabel(provider: AgentProviderId, model: string): string {
  return PROGRAMS[provider].models.find(entry => entry.id === model)?.label ?? model
}
