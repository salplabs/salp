import { DESK_TOOLS, IDE_TOOLS, type IdeToolSpec } from './tools'
import {
  record,
  type AgentProjectCapabilities,
  type CapabilityStatus,
  type ToolRequirement
} from './projectCapabilities'

export {
  emptyProjectCapabilities,
  parseProjectCapabilities,
  type AgentProjectCapabilities,
  type CapabilityStatus,
  type ToolRequirement
} from './projectCapabilities'

const PROJECT: readonly ToolRequirement[] = ['project']

export function toolAvailability(
  tool: IdeToolSpec,
  capabilities?: AgentProjectCapabilities,
  input?: Record<string, unknown>,
  catalog: readonly IdeToolSpec[] = IDE_TOOLS
): CapabilityStatus {
  if (!capabilities)
    return { state: 'unknown', reason: 'Legacy client did not capture project capabilities.' }
  if (
    ['EditModel', 'EditAnimation', 'EditParticle', 'ApplySemanticPlan'].includes(tool.name) &&
    !catalog.some(tool => tool.name === 'ApplyEdits')
  )
    return { state: 'unavailable', reason: 'The canonical ApplyEdits executor is not registered.' }
  if (tool.name === 'EditAnimation') {
    const properties = record(
      catalog.find(tool => tool.name === 'ApplyEdits')?.inputSchema.properties
    )
    if (!properties || !Object.prototype.hasOwnProperty.call(properties, 'guards'))
      return {
        state: 'unavailable',
        reason: 'The canonical ApplyEdits executor does not support reserved read guards.'
      }
  }
  if (
    ['CreateFeature', 'ListFeatures'].includes(tool.name) &&
    typeof input?.kind === 'string' &&
    !capabilities.features.ids.includes(input.kind)
  )
    return {
      state: 'unavailable',
      reason: `Feature kind ${input.kind} was not captured for this turn.`
    }
  if (
    ['CreateFeature', 'ListFeatures'].includes(tool.name) &&
    input?.source === 'vanilla' &&
    capabilities.features.vanilla.state !== 'ready'
  )
    return {
      state: capabilities.features.vanilla.state,
      reason:
        capabilities.features.vanilla.reason ??
        'No vanilla release is downloaded; use source project.'
    }
  for (const requirement of tool.requires ?? PROJECT) {
    const available = requirement.startsWith('toolkit:')
      ? (capabilities.toolkits.find(toolkit => toolkit.id === requirement.slice(8)) ?? {
          state: 'unavailable' as const,
          reason: `${requirement} is not registered.`
        })
      : capabilities[requirement as Exclude<ToolRequirement, `toolkit:${string}`>]
    if (available.state !== 'ready')
      return {
        state: available.state,
        reason: available.reason ?? `${requirement} is ${available.state}.`
      }
  }
  return { state: 'ready' }
}
/** Legacy callers retain their old catalog; captured callers advertise only supported ready tools. */
export function availableTools(
  capabilities?: AgentProjectCapabilities,
  desk = false
): readonly IdeToolSpec[] {
  const catalog = desk ? DESK_TOOLS : IDE_TOOLS
  return capabilities
    ? catalog.filter(tool => toolAvailability(tool, capabilities).state === 'ready')
    : catalog
}
export function capabilityReport(capabilities?: AgentProjectCapabilities) {
  return {
    version: 1,
    captured: !!capabilities,
    capabilities: capabilities ?? null,
    tools: IDE_TOOLS.map(tool => ({
      name: tool.name,
      ...toolAvailability(tool, capabilities),
      requires: tool.requires ?? PROJECT
    }))
  }
}
export function unavailableToolResult(name: string, availability: CapabilityStatus) {
  return {
    ok: false,
    output: `${name} is ${availability.state}: ${availability.reason ?? 'the captured project capability is not ready'}. GetCapabilities describes this turn; a new turn captures updated readiness.`,
    data: { version: 1 as const, error: { code: 'CAPABILITY_UNAVAILABLE', retryable: false } }
  }
}
