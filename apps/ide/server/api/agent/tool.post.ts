import { defineHandler, readBody } from 'h3'
import { requireAgentAccess } from '../../utils/agentAccess'
import { completeAgentTool } from '../../utils/agentHost'
import { sanitizeToolResult } from '@salplabs/agent-host/toolBroker'

export default defineHandler(async event => {
  requireAgentAccess(event)
  const body = await readBody<Record<string, unknown>>(event)
  const requestId =
    body && typeof body === 'object' && typeof body.requestId === 'string' ? body.requestId : ''
  if (!requestId) {
    event.res.status = 400
    return { ok: false }
  }
  return { ok: completeAgentTool(requestId, sanitizeToolResult(body)) }
})
