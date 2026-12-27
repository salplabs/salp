import { createMemo } from '@solidjs/signals'
import { whenSettled as settled } from '~/runtime/settled'
import { flushPromises } from '../../test/owner'
import { createLifetime } from '~/runtime/owner'
import { describe, expect, it, vi } from 'vitest'
import { useInitialWorkspaceRestore } from './useInitialWorkspaceRestore'

describe('initial workspace restoration', () => {
  it('resolves an empty restore plan', async () => {
    const restore = vi.fn(async () => {})
    const scope = createLifetime()
    const boot = scope.run(() =>
      useInitialWorkspaceRestore({ restore, afterRestore: async () => {}, onError: vi.fn() })
    )
    await boot.ready
    await settled()
    expect(restore).toHaveBeenCalledOnce()
    expect(scope.run(() => boot.pending())).toBe(false)
    scope.dispose()
  })

  it('keeps the remembered project pending through project admission and recovery only', async () => {
    const project = Promise.withResolvers<void>(),
      recovery = Promise.withResolvers<void>()
    const restore = vi.fn(() => project.promise)
    const afterRestore = vi.fn(() => recovery.promise)
    const scope = createLifetime()
    const boot = scope.run(() =>
      useInitialWorkspaceRestore({ restore, afterRestore, onError: vi.fn() })
    )
    const pending = scope.run(() => createMemo(boot.pending))
    await flushPromises()
    expect(pending()).toBe(true)
    expect(restore).toHaveBeenCalledOnce()
    project.resolve()
    await flushPromises()
    expect(afterRestore).toHaveBeenCalledOnce()
    expect(pending()).toBe(true)
    recovery.resolve()
    await boot.ready
    await settled()
    expect(pending()).toBe(false)
    scope.dispose()
  })

  it('reveals the library after a failed restore and reports the failure', async () => {
    const failure = new Error('Access expired')
    const onError = vi.fn(),
      afterRestore = vi.fn(async () => {})
    const scope = createLifetime()
    const boot = scope.run(() =>
      useInitialWorkspaceRestore({
        restore: async () => {
          throw failure
        },
        afterRestore,
        onError
      })
    )
    await boot.ready
    await settled()
    expect(scope.run(boot.pending)).toBe(false)
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(afterRestore).not.toHaveBeenCalled()
    scope.dispose()
  })

  it('cancels a retiring restore without admitting late recovery', async () => {
    const project = Promise.withResolvers<void>()
    let signal!: AbortSignal
    const afterRestore = vi.fn(async () => {})
    const scope = createLifetime()
    const boot = scope.run(() =>
      useInitialWorkspaceRestore({
        restore: incoming => {
          signal = incoming
          return project.promise
        },
        afterRestore,
        onError: vi.fn()
      })
    )
    await flushPromises()
    scope.dispose()
    expect(signal.aborted).toBe(true)
    await boot.ready
    project.resolve()
    await flushPromises()
    expect(afterRestore).not.toHaveBeenCalled()
  })
})
