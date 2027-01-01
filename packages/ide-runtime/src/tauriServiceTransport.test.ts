import { expect, it, vi } from 'vite-plus/test'
import { decodeFrame, encodeFrame, type Request } from '@salplabs/protocol'
import { createTauriServiceTransport } from './tauriServiceTransport'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('./nativeInvoke', () => ({ nativeInvoke: invoke }))

it('uses raw desktop frames for vanilla imports and zero-copy views for file responses', async () => {
  const contents = new Uint8Array(1024 * 1024).fill(123)
  const reply = encodeFrame({ domain: 'vanilla', response: { type: 'file', bytes: contents } })
  invoke.mockResolvedValue(reply.buffer)
  const response = await createTauriServiceTransport().invoke({
    domain: 'vanilla',
    request: {
      type: 'installArchive',
      fileName: 'bedrock-samples-v1.26.60.5-full.zip',
      contents
    }
  })
  const [command, frame] = invoke.mock.calls[0]!
  expect(command).toBe('salp_dispatch')
  expect(frame).toBeInstanceOf(Uint8Array)
  expect(new DataView(frame.buffer).getUint32(0, true)).toBeLessThan(256)
  const request = decodeFrame<Request>(frame)
  if (request.domain !== 'vanilla' || request.request.type !== 'installArchive')
    throw new Error('Expected vanilla import')
  expect(request.request.contents).toEqual(contents)
  expect(request.request.contents.buffer).toBe(frame.buffer)
  if (response.domain !== 'vanilla' || response.response.type !== 'file')
    throw new Error('Expected vanilla file')
  expect(response.response.bytes.buffer).toBe(reply.buffer)
})

it('drops a cancelled query before dispatch through the negotiated desktop client', async () => {
  const { tauriServiceRequest } = await import('./tauriServiceTransport')
  const signal = AbortSignal.abort()
  invoke.mockClear()
  await expect(
    tauriServiceRequest({ domain: 'project', request: { type: 'version' } }, signal)
  ).rejects.toBe(signal.reason)
  expect(invoke).not.toHaveBeenCalled()
})
