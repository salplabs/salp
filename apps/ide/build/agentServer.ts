import type { Plugin } from 'vite'
import { localAgentOrigin } from '../app/workbench/agent/hostAccess.ts'

/** Local server code is loaded only for enabled development agent requests. */
export function agentServer(): Plugin {
  return {
    name: 'salp-local-agent',
    configureServer(server) {
      server.middlewares.use('/api/agent', (request, response, next) => {
        const origin = localAgentOrigin({
          enabled: process.env.SALP_AGENT_HOST === '1',
          remoteAddress: request.socket.remoteAddress,
          host: request.headers.host,
          origin: typeof request.headers.origin === 'string' ? request.headers.origin : undefined,
          fetchSite:
            typeof request.headers['sec-fetch-site'] === 'string'
              ? request.headers['sec-fetch-site']
              : undefined
        })
        if (!origin) {
          response.writeHead(403).end('The agent host only accepts local connections.')
          return
        }
        // Vite caches SSR modules and invalidates them when a dependency changes.
        // Retaining the listener here would keep serving the old module forever.
        void server
          .ssrLoadModule('/server/agent.ts')
          .then(module => module.agentListener(request, response))
          .catch(next)
      })
    }
  }
}
