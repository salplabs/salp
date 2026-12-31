import { defineHandler, readBody, HTTPError } from 'h3'
import { requireAgentAccess } from '../../utils/agentAccess'
import { createHostRunner } from '../../utils/agentHost'
import { parseTurnRequest } from '@salplabs/agent-host/protocol'

export default defineHandler(async event => {
  const origin = requireAgentAccess(event)
  const request = parseTurnRequest(await readBody(event))
  if (!request) throw new HTTPError({ status: 400, message: 'Invalid agent request.' })
  const run = await createHostRunner(origin)
  await run.prewarm(request)
  return { ok: true }
})
