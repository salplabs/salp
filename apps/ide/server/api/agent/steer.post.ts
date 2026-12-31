import { defineHandler, readBody, HTTPError } from 'h3'
import { requireAgentAccess } from '../../utils/agentAccess'
import { steerAgentTurn } from '../../utils/agentHost'
import { parseSteerRequest } from '@salplabs/agent-host/protocol'

export default defineHandler(async event => {
  requireAgentAccess(event)
  const request = parseSteerRequest(await readBody(event))
  if (!request) throw new HTTPError({ status: 400, message: 'Invalid steering request.' })
  return { accepted: await steerAgentTurn(request) }
})
