import { defineHandler, readBody, HTTPError } from 'h3'
import { requireAgentAccess } from '../../utils/agentAccess'
import { completeAgentInput } from '../../utils/agentHost'

export default defineHandler(async event => {
  requireAgentAccess(event)
  const body = await readBody<Record<string, unknown>>(event)
  if (
    typeof body?.requestId !== 'string' ||
    !body.answers ||
    typeof body.answers !== 'object' ||
    JSON.stringify(body.answers).length > 100_000
  ) {
    throw new HTTPError({ status: 400, message: 'Invalid agent answer.' })
  }
  return { ok: completeAgentInput(body.requestId, body.answers) }
})
