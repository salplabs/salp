import { afterEach, describe, expect, it } from 'vite-plus/test'
import {
  createBrowserServiceClient,
  createMemoryServiceTransport,
  setBrowserServiceDispatch
} from './browserServiceTransport'
import { createBrowserServiceClientFromModule } from './browserWasmService'
import { createServiceClient } from './serviceClient'
import { decodeFrame, encodeFrame, type Request, type Response } from '@salpland/protocol'

describe('service client transports', () => {
  afterEach(() => {
    setBrowserServiceDispatch(undefined)
  })

  it('routes the same client through a memory transport', async () => {
    const transport = createMemoryServiceTransport((req: Request): Response => {
      expect(req).toEqual({ domain: 'project', request: { type: 'version' } })
      return { domain: 'project', response: { type: 'version', version: 'test' } }
    })
    const client = createServiceClient(transport)
    const version = await client.request({ domain: 'project', request: { type: 'version' } })
    expect(version).toEqual({ type: 'version', version: 'test' })
  })

  it('rejects responses outside the route table', async () => {
    const transport = createMemoryServiceTransport((): Response => ({
      domain: 'project',
      response: { type: 'version', version: 'test' }
    }))
    const client = createServiceClient(transport)
    await expect(
      client.request({ domain: 'project', request: { type: 'capabilities' } })
    ).rejects.toThrow('service answered project/capabilities with project/version')
  })

  it('rejects domain-mismatched responses', async () => {
    const transport = createMemoryServiceTransport((): Response => ({
      domain: 'fs',
      response: { type: 'empty' }
    }))
    const client = createServiceClient(transport)
    await expect(
      client.request({ domain: 'project', request: { type: 'version' } })
    ).rejects.toThrow('service answered project/version with fs/empty')
  })

  it('binds browser dispatch bytes to the generated client', async () => {
    setBrowserServiceDispatch(async requestBytes => {
      const req = decodeFrame<Request>(requestBytes)
      expect(req).toEqual({ domain: 'project', request: { type: 'capabilities' } })
      return encodeFrame({
        domain: 'project',
        response: {
          type: 'capabilities',
          version: '0.0.0',
          build: true,
          session: true,
          lsp: false,
          fileSystemAccessRequired: true,
          modes: ['debug', 'production']
        }
      } satisfies Response)
    })
    const capabilities = await createBrowserServiceClient().request({
      domain: 'project',
      request: { type: 'capabilities' }
    })
    expect(capabilities.type).toBe('capabilities')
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
