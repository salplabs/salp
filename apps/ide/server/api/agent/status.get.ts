import { defineHandler } from 'h3'
import { agentHostStatus } from '../../utils/agentHost'
import { agentClientToken, requireAgentAccess } from '../../utils/agentAccess'

export default defineHandler(async event => {
  requireAgentAccess(event, 'status')
  return { ...(await agentHostStatus()), clientToken: agentClientToken }
})
