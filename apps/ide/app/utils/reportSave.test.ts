import { expect, it, vi } from 'vitest'
import { OperationRetiredError } from '@salplabs/ide-core/workspace'
import { reportSave } from './reportSave'

const failing = (cause: unknown) => async () => {
  throw cause
}

it('tells why a save failed, for one file and for all', async () => {
  const add = vi.fn()
  expect(await reportSave({ add }, failing(new Error('The disk is full.')))).toBe(false)
  const several = [
    new OperationRetiredError('superseded', 'The project is closed.'),
    new Error('The disk is full.')
  ]
  expect(await reportSave({ add }, failing(new AggregateError(several)))).toBe(false)
  expect(add).toHaveBeenCalledTimes(2)
  for (const [message] of add.mock.calls)
    expect(message).toMatchObject({ title: 'Save failed', description: 'The disk is full.' })
})

it('says nothing about the save of a closed project, nor about one that worked', async () => {
  const add = vi.fn()
  const retired = new OperationRetiredError('superseded', 'The project is closed.')
  expect(await reportSave({ add }, failing(retired))).toBe(false)
  expect(await reportSave({ add }, failing(new AggregateError([retired])))).toBe(false)
  expect(await reportSave({ add }, async () => {})).toBe(true)
  expect(add).not.toHaveBeenCalled()
})

it('explains failures of the build session, which are not always errors', async () => {
  const add = vi.fn()
  await reportSave({ add }, failing(new Map([['message', 'parser rejected the document']])))
  expect(add).toHaveBeenCalledWith(
    expect.objectContaining({ description: 'message: parser rejected the document' })
  )
})
