import type { AgentToolkits } from '~/workbench/agent/changes/ideAgentWorkspace'

/** What the features lend to the agent. Each part loads when the agent first uses it. */
export const agentToolkits: AgentToolkits = {
  texture: async () => (await import('~/features/texture/agentTextureToolkit')).textureAgentToolkit,
  model: async () => (await import('~/features/model/agentModelToolkit')).modelAgentToolkit,
  particle: async () =>
    (await import('~/features/particle/agentParticleToolkit')).particleAgentToolkit,
  structure: async () =>
    (await import('~/features/structure/agentStructureToolkit')).structureAgentToolkit,
  'model-commands': async () =>
    (await import('~/features/model/agentModelCommands')).modelCommandToolkit
}
