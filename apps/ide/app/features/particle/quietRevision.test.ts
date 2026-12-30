import { createSignal, flush } from '@solidjs/signals'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { createLifetime } from '~/runtime/owner'
import { createQuietRevision } from './runtime/quietRevision'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

it('has the revision at once and then follows only when edits pause', () => {
  const scope = createLifetime(null)
  const [revision, setRevision] = createSignal(1)
  const quiet = scope.run(() => createQuietRevision(() => ({ revision })))
  flush()
  expect(quiet()).toBe(1)
  for (let next = 2; next < 60; next++) {
    setRevision(next)
    flush()
    vi.advanceTimersByTime(16)
    flush()
    expect(quiet()).toBe(1)
  }
  vi.advanceTimersByTime(200)
  flush()
  expect(quiet()).toBe(59)
  scope.dispose()
})
