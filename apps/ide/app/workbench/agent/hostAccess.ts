/** The agent host runs with the local user's CLI credentials. Never expose it on a LAN. */
export const LOCAL_HOST_UNAVAILABLE =
  'Use the Salp desktop app for local agents. Development servers can enable agents with SALP_AGENT_HOST=1. Hosted browser builds need a local companion.'

export function localAgentOrigin(input: {
  enabled: boolean
  remoteAddress?: string
  host?: string
  origin?: string
  fetchSite?: string
}): string | null {
  if (!input.enabled) return null
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(input.remoteAddress ?? '')) return null
  try {
    const url = new URL(`http://${input.host}`)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null
    if (input.origin && input.origin !== url.origin) return null
    if (input.fetchSite && input.fetchSite !== 'same-origin' && input.fetchSite !== 'none')
      return null
    return url.origin
  } catch {
    return null
  }
}
