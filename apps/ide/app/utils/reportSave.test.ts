import { expect, it, vi } from 'vitest'
import { reportSave, ReportedSaveError } from './reportSave'

const failing = (cause: unknown) => async () => {
  throw cause
}

it('tells why a save failed, for one file and for all', async () => {
  const add = vi.fn()
  expect(await reportSave({ add }, failing(new Error('The disk is full.')))).toBe(false)
  const several = [new ReportedSaveError('Told already.'), new Error('The disk is full.')]
  expect(await reportSave({ add }, failing(new AggregateError(several)))).toBe(false)
  expect(add).toHaveBeenCalledTimes(2)
  for (const [message] of add.mock.calls)
    expect(message).toMatchObject({ title: 'Save failed', description: 'The disk is full.' })
})

it('does not repeat what the user was told, and says nothing about a save that worked', async () => {
  const add = vi.fn()
  const told = new ReportedSaveError('Told already.')
  expect(await reportSave({ add }, failing(told))).toBe(false)
  expect(await reportSave({ add }, failing(new AggregateError([told])))).toBe(false)
  expect(await reportSave({ add }, async () => {})).toBe(true)
  expect(add).not.toHaveBeenCalled()
})
