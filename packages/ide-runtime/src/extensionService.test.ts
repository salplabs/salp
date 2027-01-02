import { afterEach, expect, it, vi } from 'vite-plus/test'
import { extensionRequest } from './extensionService'
import { statelessRequest } from './runtimeService'

vi.mock('./runtimeService', () => ({ statelessRequest: vi.fn(async () => ({ type: 'empty' })) }))
afterEach(() => vi.unstubAllGlobals())

it('changes the store in one tab at a time', async () => {
  const pending = Promise.withResolvers<void>()
  const request = vi.fn(async (_name: string, work: () => unknown) => {
    await pending.promise
    return work()
  })
  vi.stubGlobal('navigator', { locks: { request } })
  await extensionRequest({ type: 'catalog', refresh: false })
  expect(request).not.toHaveBeenCalled()
  vi.mocked(statelessRequest).mockClear()
  const removing = extensionRequest({ type: 'remove', id: 'a' })
  expect(statelessRequest).not.toHaveBeenCalled()
  pending.resolve()
  await removing
  expect(statelessRequest).toHaveBeenCalledOnce()
})
