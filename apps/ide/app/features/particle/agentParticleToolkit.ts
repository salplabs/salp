import type { ParticleToolkit } from '~/workbench/agent/tools/visualToolkit'

/** The particle engine and GPU code stay behind the first explicit preview request. */
export const particleAgentToolkit: ParticleToolkit = {
  id: 'particle',
  async preview(input) {
    return (await import('./agentParticlePreview')).previewAgentParticle(input)
  }
}
