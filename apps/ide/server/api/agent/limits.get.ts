import { defineHandler } from 'h3'
import { agentHostLimits } from '../../utils/agentHost'
import { requireAgentAccess } from '../../utils/agentAccess'

export default defineHandler(event => {
  requireAgentAccess(event, 'status')
  return agentHostLimits()
})
