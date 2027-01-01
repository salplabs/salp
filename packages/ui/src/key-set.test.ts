import { createRoot, createSignal, flush } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { createKeySet } from './key-set'

it('holds what it was given and nothing that every object has', () => {
  const [names, setNames] = createSignal(['a', 'constructor'])
  const { set, dispose } = createRoot(dispose => ({ set: createKeySet(names), dispose }))
  expect(set.a).toBe(true)
  expect(set.constructor).toBe(true)
  expect(set.toString).toBeUndefined()
  setNames(['toString'])
  flush()
  expect(set.a).toBeUndefined()
  expect(set.constructor).toBeUndefined()
  expect(set.toString).toBe(true)
  dispose()
})
