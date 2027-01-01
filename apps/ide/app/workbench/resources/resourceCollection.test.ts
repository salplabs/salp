import { expect, it } from 'vitest'
import { createDocumentResource } from './documentResource'
import { createResourceCollection } from './resourceCollection'

it('discards the edits of every member, also of a deleted file', async () => {
  const deleted = createDocumentResource({ identity: 'deleted', revert: async () => null })
  const kept = createDocumentResource({ identity: 'kept', revert: async () => 'saved' })
  const collection = createResourceCollection(
    'group',
    () => [deleted, kept],
    () => {
      deleted.dispose()
      kept.dispose()
    }
  )
  await Promise.all([deleted.load('saved', true), kept.load('saved', true)])
  await Promise.all([deleted.commit('edited'), kept.commit('edited')])

  await collection.revert()
  expect(collection.hasUnsavedChangesNow()).toBe(true)
  expect(await collection.discard()).toBe(true)
  expect(collection.hasUnsavedChangesNow()).toBe(false)
  expect(kept.source.value).toBe('saved')
  collection.dispose()
})

it('drains every member before close releases them, even when another member fails', async () => {
  let finish!: () => void
  const a = createDocumentResource({ identity: 'a' })
  const b = createDocumentResource({ identity: 'b' })
  await Promise.all([a.load('a', true), b.load('b', true)])
  await a
    .edit(() => {
      throw new Error('bad preparation')
    })
    .catch(() => {})
  const editing = b.edit(
    () =>
      new Promise<string>(resolve => {
        finish = () => resolve('B')
      })
  )
  let disposed = false
  const collection = createResourceCollection(
    'group',
    () => [a, b],
    () => {
      disposed = true
      a.dispose()
      b.dispose()
    }
  )
  const closing = collection.close()
  const failure = expect(closing).rejects.toThrow('bad preparation')
  await Promise.resolve()
  await Promise.resolve()
  expect(disposed).toBe(false)
  finish()
  expect(await editing).toBe(true)
  await failure
  expect(disposed).toBe(true)
  expect(b.source.value).toBe('B')
})
