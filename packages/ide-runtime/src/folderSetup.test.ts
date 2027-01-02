import { expect, it, vi } from 'vite-plus/test'
import { setUpFolder } from './folderSetup'
import type { ServiceClient } from './serviceClient'

function folder(packs: string[]) {
  const request = vi.fn(async (_request: { request: { type: string } }) => ({
    type: 'paths',
    paths: packs
  }))
  const written = () => request.mock.calls.some(([sent]) => sent.request.type === 'adoptPacks')
  const service = { request } as unknown as Pick<ServiceClient, 'request'>
  return { request, written, options: { name: 'Ruby', rootPath: '/ruby', service } }
}

it('writes a config only after the user agrees', async () => {
  const { request, written, options } = folder(['Ruby BP'])
  const confirm = vi.fn(async () => {
    expect(written()).toBe(false)
    return true
  })
  const { signal } = new AbortController()
  await setUpFolder({ ...options, confirm, signal })
  expect(confirm).toHaveBeenCalledExactlyOnceWith({ name: 'Ruby', packs: ['Ruby BP'] }, signal)
  expect(request).toHaveBeenLastCalledWith(
    {
      domain: 'fs',
      request: { type: 'adoptPacks', rootPath: '/ruby', name: 'Ruby' }
    },
    signal
  )
})

it('writes nothing when declined, and cancels quietly', async () => {
  const { written, options } = folder(['Ruby BP'])
  await expect(setUpFolder({ ...options, confirm: async () => false })).rejects.toMatchObject({
    name: 'AbortError'
  })
  expect(written()).toBe(false)
})

it('does not offer to set up a folder without packs', async () => {
  const { options } = folder([])
  const confirm = vi.fn(async () => true)
  await expect(setUpFolder({ ...options, confirm })).rejects.toThrow('no config.json and no packs')
  expect(confirm).not.toHaveBeenCalled()
})
