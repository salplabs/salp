import { defineHandler, readBody, HTTPError } from 'h3'
import { requireAgentAccess } from '../../utils/agentAccess'
import { createHostRunner } from '../../utils/agentHost'
import { agentStream } from '../../utils/agentStream'
import { parseTurnRequest } from '@salplabs/agent-host/protocol'

export default defineHandler(async event => {
  const origin = requireAgentAccess(event)
  const request = parseTurnRequest(await readBody(event))
  if (!request) throw new HTTPError({ status: 400, message: 'Invalid agent request.' })
  event.res.headers.set('content-type', 'application/x-ndjson; charset=utf-8')
  event.res.headers.set('cache-control', 'no-store, no-transform')
  event.res.headers.set('x-accel-buffering', 'no')
  const abort = new AbortController()
  // IncomingMessage.close also fires when the POST body has been fully read.
  // The response owns this lifetime: only its disconnect should stop the turn.
  const onClose = () => abort.abort()
  const response = event.runtime?.node?.res
  response?.once('close', onClose)
  return agentStream(
    async (send, signal) => {
      const run = await createHostRunner(origin)
      if (!signal.aborted) await run(request, send, signal)
    },
    abort,
    () => response?.off('close', onClose)
  )
})
