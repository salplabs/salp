import { expect, it, vi } from 'vitest'
import { useWorkspace } from '../../test/workspace'
import { saveDocument } from './documentWriter'

it('keeps the path reserved after disk success through a failed publication', async () => {
  const { controller } = useWorkspace()
  const publish = Promise.withResolvers<void>()
  const document = {
    path: 'a.json',
    authorizeWrite: () => true,
    snapshot: () => ({ source: 'new' })
  }
  const result = saveDocument(document, 'new', {
    controller,
    read: async () => null,
    write: async () => {},
    publish: () => publish.promise
  })
  if ((await result.onDisk).kind !== 'written') throw new Error('Unexpected conflict')
  const next = vi.fn(async () => {})
  const queued = controller.write(document.path, next)
  await new Promise(resolve => setTimeout(resolve))
  expect(next).not.toHaveBeenCalled()
  publish.reject(new Error('Index unavailable'))
  await expect(result.published).rejects.toThrow('Index unavailable')
  await queued
  expect(next).toHaveBeenCalledOnce()
})
