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

const REQUIREMENTS: Record<string, readonly ToolRequirement[]> = {
  InspectFeature: ['analysis'],
  FindSymbolReferences: ['analysis'],
  PlanRename: ['analysis'],
  ListCodeActions: ['analysis'],
  ApplySemanticPlan: ['analysis'],
  ListFeatures: ['features'],
  CreateFeature: ['features'],
  LookupSchema: ['analysis'],
  ReadLints: ['analysis'],
  BedrockDocs: ['knowledge'],
  VanillaExample: ['knowledge'],
  DraftFolder: ['native'],
  GitStatus: ['git'],
  GitDiff: ['git'],
  ViewImage: ['rendering'],
  ViewTexture: ['toolkit:texture', 'rendering'],
  EditTexture: ['toolkit:texture', 'rendering'],
  TextureLayout: ['toolkit:texture', 'rendering'],
  CreateModelTexture: ['toolkit:texture', 'rendering'],
  TextureReferences: ['toolkit:texture', 'rendering'],
  EditModel: ['toolkit:model-commands'],
  EditAnimation: ['toolkit:model-commands'],
  EditParticle: ['toolkit:model-commands'],
  InspectStructure: ['toolkit:structure'],
  EditStructure: ['toolkit:structure'],
  ViewStructure: ['toolkit:structure', 'rendering'],
  InspectModel: ['toolkit:model'],
  ViewModel: ['toolkit:model', 'rendering', 'gpu'],
  PreviewParticle: ['toolkit:particle', 'rendering', 'gpu']
}
function toolRequirements(tool: IdeToolSpec): readonly ToolRequirement[] {
  if (['GetCapabilities', 'GenerateUUID', 'AskUser'].includes(tool.name)) return tool.requires ?? []
  return [
    ...new Set<ToolRequirement>(['project', ...(tool.requires ?? REQUIREMENTS[tool.name] ?? [])])
  ]
}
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
  for (const requirement of toolRequirements(tool)) {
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
      requires: toolRequirements(tool)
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
/** A deterministic size fixture, not a token estimate or a performance benchmark. */
export function measureToolContext(
  tools: readonly unknown[],
  capabilities?: AgentProjectCapabilities
) {
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
  return {
    toolCount: tools.length,
    definitionBytes: bytes(tools),
    capabilityBytes: bytes(capabilityReport(capabilities))
  }
}
