import { createAgentHost, agentHostLimits, agentHostStatus } from '@salpland/agent-host/host'

const host = createAgentHost()
export { agentHostLimits, agentHostStatus }
export const {
  steerAgentTurn,
  decideAgentPermission,
  completeAgentInput,
  completeAgentTool,
  getToolSession,
  callSessionTool,
  createHostRunner
} = host
