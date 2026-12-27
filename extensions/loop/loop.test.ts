import { expect, it } from 'vite-plus/test'
import { apply } from './transformers/loop'

function guardedRange(to: number) {
  const from = 9007199254740992
  let reads = 0
  return {
    from,
    get to() {
      if (++reads > 10) throw new Error('Range did not advance')
      return to
    }
  }
}

it('expands a single inclusive endpoint even when adding one would round back to it', () => {
  const range = guardedRange(9007199254740992)
  expect(apply('loop.json', { $loop: { in: range, template: { result: '{{i}}' } } })).toEqual({
    result: range.from
  })
})

it('rejects a range that cannot advance to its endpoint', () => {
  const range = guardedRange(9007199254740994)
  expect(() => apply('loop.json', { $loop: { in: range, template: {} } })).toThrow(
    'range cannot advance'
  )
})
