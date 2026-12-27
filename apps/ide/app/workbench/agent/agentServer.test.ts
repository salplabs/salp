import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Connect, ViteDevServer } from 'vite'
import { afterEach, expect, it, vi } from 'vitest'
import { agentServer } from '../../../build/agentServer'

afterEach(() => vi.unstubAllEnvs())

it('uses Vite SSR invalidation for edits to agent routes and handlers', async () => {
  vi.stubEnv('SALP_AGENT_HOST', '1')
  let middleware!: Connect.NextHandleFunction
  const first = vi.fn((_request: IncomingMessage, response: ServerResponse) =>
    response.end('first')
  )
  const updated = vi.fn((_request: IncomingMessage, response: ServerResponse) =>
    response.end('updated')
  )
  const ssrLoadModule = vi
    .fn()
    .mockResolvedValueOnce({ agentListener: first })
    .mockResolvedValueOnce({ agentListener: updated })
  const plugin = agentServer()
  const configure = plugin.configureServer
  if (typeof configure !== 'function') throw new Error('Expected agent server hook')
  configure.call(
    {} as never,
    {
      middlewares: {
        use: (_path: string, handler: Connect.NextHandleFunction) => {
          middleware = handler
        }
      },
      ssrLoadModule
    } as unknown as ViteDevServer
  )
  const request = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:3000' }
  } as unknown as IncomingMessage
  async function serve() {
    return new Promise<string>((resolve, reject) => {
      middleware(request, { end: resolve } as unknown as ServerResponse, reject)
    })
  }
  expect(await serve()).toBe('first')
  expect(await serve()).toBe('updated')
  expect(ssrLoadModule).toHaveBeenCalledTimes(2)
})
