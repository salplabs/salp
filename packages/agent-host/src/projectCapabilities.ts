/*
 * The capability snapshot a project reports, without the tool catalog: the protocol and
 * the IDE parse and default it before any tool loads. `./capabilities` adds the
 * per-tool availability that needs `IDE_TOOLS`.
 */

export type CapabilityState = 'ready' | 'pending' | 'unavailable' | 'unknown'
export type CapabilityStatus = { state: CapabilityState; reason?: string }
export type ToolRequirement =
  | 'project'
  | 'analysis'
  | 'knowledge'
  | 'features'
  | 'git'
  | 'native'
  | 'rendering'
  | 'gpu'
  | `toolkit:${string}`
/** A bounded turn-admission snapshot of support/readiness, never project roots or runtime handles. */
export type AgentProjectCapabilities = {
  version: 1
  project: CapabilityStatus
  analysis: CapabilityStatus
  knowledge: CapabilityStatus
  /**
   * Feature kinds CreateFeature can copy, such as `entity`, and whether a
   * vanilla release is downloaded to copy from (project bases need none).
   */
  features: CapabilityStatus & { ids: string[]; vanilla: CapabilityStatus }
  toolkits: (CapabilityStatus & { id: string })[]
  git: CapabilityStatus
  native: CapabilityStatus
  rendering: CapabilityStatus
  gpu: CapabilityStatus
}
const STATES: readonly CapabilityState[] = ['ready', 'pending', 'unavailable', 'unknown']
/** The value as a plain object, or null for arrays, null and primitives. */
export const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
const id = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 128 &&
  value.trim() === value &&
  !/[\u0000-\u001f]/.test(value) &&
  !/^(?:\/|[A-Za-z]:[\\/]|[a-z][a-z0-9+.-]*:\/\/)/i.test(value)
function status(value: unknown): CapabilityStatus | null {
  const input = record(value)
  if (
    !input ||
    !STATES.includes(input.state as CapabilityState) ||
    (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > 512))
  )
    return null
  return {
    state: input.state as CapabilityState,
    ...(typeof input.reason === 'string' ? { reason: input.reason } : {})
  }
}
export function parseProjectCapabilities(value: unknown): AgentProjectCapabilities | undefined {
  const input = record(value)
  if (!input || input.version !== 1) return undefined
  const project = status(input.project),
    analysis = status(input.analysis),
    knowledge = status(input.knowledge),
    features = status(input.features),
    git = status(input.git),
    native = status(input.native),
    rendering = status(input.rendering),
    gpu = status(input.gpu)
  const featureIds = record(input.features)?.ids
  const vanilla = status(record(input.features)?.vanilla)
  if (
    !project ||
    !analysis ||
    !knowledge ||
    !features ||
    !vanilla ||
    !git ||
    !native ||
    !rendering ||
    !gpu ||
    !Array.isArray(featureIds) ||
    featureIds.length > 256 ||
    !featureIds.every(id) ||
    !Array.isArray(input.toolkits) ||
    input.toolkits.length > 64
  )
    return undefined
  const toolkits: AgentProjectCapabilities['toolkits'] = []
  for (const value of input.toolkits) {
    const input = record(value),
      available = status(value)
    if (!input || !id(input.id) || !available || toolkits.some(toolkit => toolkit.id === input.id))
      return undefined
    toolkits.push({ id: input.id, ...available })
  }
  const result: AgentProjectCapabilities = {
    version: 1,
    project,
    analysis,
    knowledge,
    features: { ...features, ids: [...new Set(featureIds)], vanilla },
    toolkits,
    git,
    native,
    rendering,
    gpu
  }
  return new TextEncoder().encode(JSON.stringify(result)).length <= 16_000 ? result : undefined
}

export function emptyProjectCapabilities(
  state: CapabilityState = 'unknown',
  reason = 'The project did not report this capability.'
): AgentProjectCapabilities {
  const available = (): CapabilityStatus => ({ state, reason })
  return {
    version: 1,
    project: available(),
    analysis: available(),
    knowledge: available(),
    features: { ...available(), ids: [], vanilla: available() },
    toolkits: [],
    git: available(),
    native: available(),
    rendering: available(),
    gpu: available()
  }
}
