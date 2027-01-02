import { createSignal, flush } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { createLifetime } from '~/shared/owner'
import { startupGate } from '~/language/projectDiagnostics'

it('allows background work when diagnostics settle or after two seconds', () => {
  vi.useFakeTimers()
  const scope = createLifetime()
  try {
    const [diagnostics, setDiagnostics] = createSignal(false)
    const settled = scope.run(() => startupGate(diagnostics))
    expect(settled()).toBe(false)
    setDiagnostics(true)
    flush()
    expect(settled()).toBe(true)
    setDiagnostics(false)
    vi.advanceTimersByTime(1999)
    flush()
    expect(settled()).toBe(false)
    vi.advanceTimersByTime(1)
    flush()
    expect(settled()).toBe(true)
  } finally {
    scope.dispose()
    vi.useRealTimers()
  }
})
