import { emptyProjectCapabilities, type AgentProjectCapabilities } from '../capabilities'

/** Synthetic readiness scenarios contain no project files, roots, user text or provider credentials. */
export function capabilityScenarios(): Record<
  'disconnected' | 'browser' | 'full',
  AgentProjectCapabilities
> {
  const disconnected = emptyProjectCapabilities('unavailable', 'No project is connected.')
  const browser: AgentProjectCapabilities = {
    ...emptyProjectCapabilities('unavailable'),
    project: { state: 'ready' },
    analysis: { state: 'pending' },
    knowledge: { state: 'ready' },
    features: {
      state: 'ready',
      ids: ['entity', 'block'],
      vanilla: { state: 'unavailable', reason: 'No vanilla release is downloaded.' }
    },
    toolkits: [{ id: 'texture', state: 'ready' }],
    rendering: { state: 'ready' }
  }
  const full: AgentProjectCapabilities = {
    ...browser,
    analysis: { state: 'ready' },
    native: { state: 'ready' },
    git: { state: 'ready' },
    gpu: { state: 'ready' },
    toolkits: ['texture', 'model', 'particle', 'model-commands'].map(id => ({ id, state: 'ready' }))
  }
  return { disconnected, browser, full }
}

export async function measureCapabilityScenarios() {
  const { availableTools, capabilityReport } = await import('../capabilities')
  const { handleMcpRpc } = await import('../mcp')
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
  const measurements = []
  for (const [scenario, capabilities] of Object.entries(capabilityScenarios())) {
    const session = {
      protocol: {},
      tools: availableTools(capabilities),
      call: async () => ({ ok: true, output: '' })
    }
    const initialized = (await handleMcpRpc(
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } },
      session
    )) as { result: { protocolVersion: string } }
    const listed = (await handleMcpRpc({ id: 2, method: 'tools/list' }, session)) as {
      result: { tools: unknown[] }
    }
    measurements.push({
      scenario,
      protocolVersion: initialized.result.protocolVersion,
      toolCount: listed.result.tools.length,
      definitionBytes: bytes(listed.result.tools),
      capabilityBytes: bytes(capabilityReport(capabilities))
    })
  }
  return measurements
}
