import { describe, expect, it } from 'vite-plus/test'
import { createBrowserServiceClientFromModule } from './browserWasmService'
import { createServiceClient } from './serviceClient'
import { decodeFrame, encodeFrame, type Request, type Response } from '@salplabs/protocol'

describe('service client transports', () => {
  it('routes the same client through a memory transport', async () => {
    const client = createServiceClient({
      invoke: async (req: Request): Promise<Response> => {
        expect(req).toEqual({ domain: 'project', request: { type: 'version' } })
        return { domain: 'project', response: { type: 'version', version: 'test' } }
      }
    })
    const version = await client.request({ domain: 'project', request: { type: 'version' } })
    expect(version).toEqual({ type: 'version', version: 'test' })
  })

  it('rejects responses outside the route table', async () => {
    const client = createServiceClient({
      invoke: async (): Promise<Response> => ({
        domain: 'project',
        response: { type: 'version', version: 'test' }
      })
    })
    await expect(
      client.request({ domain: 'project', request: { type: 'capabilities' } })
    ).rejects.toThrow('service answered project/capabilities with project/version')
  })

  it('rejects domain-mismatched responses', async () => {
    const client = createServiceClient({
      invoke: async (): Promise<Response> => ({
        domain: 'fs',
        response: { type: 'empty' }
      })
    })
    await expect(
      client.request({ domain: 'project', request: { type: 'version' } })
    ).rejects.toThrow('service answered project/version with fs/empty')
  })

  it('passes dispatch through createBrowserServiceClientFromModule without a module global', async () => {
    const client = createBrowserServiceClientFromModule({
      dispatch: async requestBytes => {
        const req = decodeFrame<Request>(requestBytes)
        expect(req).toEqual({ domain: 'project', request: { type: 'version' } })
        return encodeFrame({
          domain: 'project',
          response: { type: 'version', version: 'from-module' }
        } satisfies Response)
      }
    })
    expect(await client.request({ domain: 'project', request: { type: 'version' } })).toEqual({
      type: 'version',
      version: 'from-module'
    })
  })
})

it('does not dispatch a request that was cancelled before it reached the client', async () => {
  const signal = AbortSignal.abort()
  let calls = 0
  const client = createServiceClient({
    invoke: async () => {
      calls++
      return { domain: 'project', response: { type: 'version', version: 'test' } }
    }
  })
  await expect(
    client.request({ domain: 'project', request: { type: 'version' } }, signal)
  ).rejects.toBe(signal.reason)
  expect(calls).toBe(0)
})
