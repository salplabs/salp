import { createEffect, flush, onCleanup } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { createLatePart } from './latePart'
import { createLifetime } from './owner'

it('creates its part once, for everyone who waits, and shows it to readers', async () => {
  const scope = createLifetime(null)
  const create = vi.fn(() => ({ name: 'agent' }))
  const seen: unknown[] = []
  const part = scope.run(() => {
    const part = createLatePart(async () => create)
    createEffect(part, value => void seen.push(value))
    return part
  })
  flush()
  expect(create).not.toHaveBeenCalled()

  const [first, second] = await Promise.all([part.load(), part.load()])
  flush()
  expect(first).toBe(second)
  expect(part()).toBe(first)
  expect(seen).toEqual([null, first])
  expect(create).toHaveBeenCalledTimes(1)
  scope.dispose()
})

it('tries again after its code could not load', async () => {
  const scope = createLifetime(null)
  const load = vi.fn(async () => () => ({}))
  load.mockRejectedValueOnce(new Error('offline'))
  const part = scope.run(() => createLatePart(load))
  await expect(part.load()).rejects.toThrow('offline')
  await expect(part.load()).resolves.toEqual({})
  scope.dispose()
})

it('ends with its owner, and creates nothing once that is gone', async () => {
  const ended = vi.fn()
  const scope = createLifetime(null)
  const part = scope.run(() =>
    createLatePart(async () => () => {
      onCleanup(ended)
      return {}
    })
  )
  await part.load()
  scope.dispose()
  expect(ended).toHaveBeenCalledTimes(1)

  const closing = createLifetime(null)
  const create = vi.fn(() => ({}))
  const late = closing.run(() => createLatePart(async () => create))
  const pending = late.load()
  closing.dispose()
  await expect(pending).rejects.toThrow('closed')
  expect(create).not.toHaveBeenCalled()
})
