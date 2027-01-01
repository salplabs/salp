// @vitest-environment jsdom
import { createSignal, flush } from '@solidjs/signals'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { inNextFrame } from './nextFrame'
import { createLifetime } from './owner'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout'] })
})
afterEach(() => {
  vi.useRealTimers()
})

it('follows after the frame, only with the last value, and not once its owner is gone', () => {
  const owner = createLifetime()
  const [path, setPath] = createSignal('a')
  const shown = owner.run(() => inNextFrame(path))!
  flush()
  expect(shown()).toBe('a')
  setPath('b')
  flush()
  expect(shown()).toBe('a')
  setPath('c')
  flush()
  vi.runAllTimers()
  flush()
  expect(shown()).toBe('c')
  setPath('d')
  flush()
  owner.dispose()
  vi.runAllTimers()
  flush()
  expect(shown()).toBe('c')
})
