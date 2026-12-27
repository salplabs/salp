import { defineHandler, readBody } from 'h3'
import { requireAgentAccess } from '../../utils/agentAccess'
import { decideAgentPermission } from '../../utils/agentHost'

export default defineHandler(async event => {
  requireAgentAccess(event)
  const body = await readBody<Record<string, unknown>>(event)
  const requestId =
    body && typeof body === 'object' && typeof body.requestId === 'string' ? body.requestId : ''
  const allow = !!body && typeof body === 'object' && body.allow === true
  if (!requestId) {
    event.res.status = 400
    return { ok: false }
  }
  return { ok: decideAgentPermission(requestId, allow) }
})
