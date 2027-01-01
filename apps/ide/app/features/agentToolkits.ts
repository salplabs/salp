import type { AgentToolkits } from '~/workbench/agent/ideAgentWorkspace'

/** What the features lend to the agent. Each part loads when the agent first uses it. */
export const agentToolkits: AgentToolkits = {
  texture: async () => (await import('./texture/agentTextureToolkit')).textureAgentToolkit,
  model: async () => (await import('./model/agentModelToolkit')).modelAgentToolkit,
  particle: async () => (await import('./particle/agentParticleToolkit')).particleAgentToolkit,
  structure: async () => (await import('./structure/agentStructureToolkit')).structureAgentToolkit,
  'model-commands': async () => (await import('./model/agentModelCommands')).modelCommandToolkit
}
