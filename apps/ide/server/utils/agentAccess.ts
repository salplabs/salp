import { randomUUID } from 'node:crypto'
import { HTTPError, type H3Event } from 'h3'
import { localAgentOrigin, LOCAL_HOST_UNAVAILABLE } from '../../app/workbench/agent/hostAccess'

// Kept in memory only; never persisted with transcripts or passed to a provider.
export const agentClientToken = randomUUID()

export function requireAgentAccess(
  event: H3Event,
  kind: 'status' | 'client' | 'mcp' = 'client'
): string {
  const origin = localAgentOrigin({
    enabled: process.env.SALP_AGENT_HOST === '1',
    remoteAddress: event.runtime?.node?.req.socket.remoteAddress,
    host: event.req.headers.get('host') ?? undefined,
    origin: event.req.headers.get('origin') ?? undefined,
    fetchSite: event.req.headers.get('sec-fetch-site') ?? undefined
  })
  if (!origin) throw new HTTPError({ status: 403, message: LOCAL_HOST_UNAVAILABLE })
  if (kind === 'client' && event.req.headers.get('x-salp-agent-client') !== agentClientToken) {
    throw new HTTPError({ status: 401, message: 'Refresh the Agent host connection.' })
  }
  event.res.headers.set('cache-control', 'no-store')
  event.res.errHeaders.set('cache-control', 'no-store')
  return origin
}
