import { expect, it } from 'vite-plus/test'
import { mapConcurrent } from './mapConcurrent'

it('bounds admitted reads, preserves input order and drains reads after failure', async () => {
  let active = 0
  let peak = 0
  const result = await mapConcurrent([0, 1, 2, 3, 4], 2, async value => {
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    return value * 2
  })
  expect(result).toEqual([0, 2, 4, 6, 8])
  expect(peak).toBe(2)
  const started: number[] = []
  let release!: () => void
  let settled = false
  const pending = mapConcurrent([0, 1, 2, 3], 2, async value => {
    started.push(value)
    if (value === 0) throw new Error('read failed')
    await new Promise<void>(resolve => {
      release = resolve
    })
  })
    .catch(error => error)
    .finally(() => {
      settled = true
    })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(settled).toBe(false)
  release()
  expect(await pending).toMatchObject({ message: 'read failed' })
  expect(started).toEqual([0, 1])
})
