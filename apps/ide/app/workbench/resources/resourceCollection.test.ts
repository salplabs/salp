import { expect, it } from 'vitest'
import { createDocumentResource } from './documentResource'
import { createResourceCollection } from './resourceCollection'

it('drains every member before close releases them, even when another member fails', async () => {
  let finish!: () => void
  const a = createDocumentResource({ identity: 'a', parse: async source => source })
  const b = createDocumentResource({ identity: 'b', parse: async source => source })
  await Promise.all([a.load('a', true), b.load('b', true)])
  await a
    .transform(() => {
      throw new Error('bad preparation')
    })
    .catch(() => {})
  const editing = b.transform(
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
