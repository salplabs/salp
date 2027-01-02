// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { createApplicationLifetime } from './appLifetime'

describe('retained application lifetime', () => {
  it('refreshes presentation without recreating project state or outlets and releases everything only on final disposal', async () => {
    const owner = {
      activePanel: 'editor',
      document: { source: 'unsaved', history: ['before'] },
      outlets: { editor: document.createElement('div') },
      dispose: vi.fn()
    }
    const create = vi.fn(async () => owner)
    const lifetime = createApplicationLifetime(create)
    const first = vi.fn(),
      second = vi.fn()
    const mount = vi.fn(current => {
      expect(current).toBe(owner)
      expect(current.activePanel).toBe('editor')
      expect(current.document.source).toBe('unsaved')
      return second
    })
    await lifetime.refresh(async () => () => first)
    await lifetime.refresh(async () => mount)
    expect(create).toHaveBeenCalledOnce()
    expect(first).toHaveBeenCalledOnce()
    expect(owner.dispose).not.toHaveBeenCalled()
    expect(mount).toHaveBeenCalledExactlyOnceWith(owner)
    lifetime.dispose()
    lifetime.dispose()
    expect(second).toHaveBeenCalledOnce()
    expect(owner.dispose).toHaveBeenCalledOnce()
  })

  it('shares asynchronous startup and rejects an older entry replacement after the latest one has mounted', async () => {
    const owner = { dispose: vi.fn() }
    const startup = Promise.withResolvers<typeof owner>()
    const oldRenderer = Promise.withResolvers<() => () => void>()
    const create = vi.fn(() => startup.promise)
    const lifetime = createApplicationLifetime(create)
    const oldMount = vi.fn(() => vi.fn()),
      currentMount = vi.fn(() => vi.fn())
    const old = lifetime.refresh(() => oldRenderer.promise)
    const current = lifetime.refresh(async () => currentMount)
    startup.resolve(owner)
    await current
    oldRenderer.resolve(oldMount)
    await old
    expect(create).toHaveBeenCalledOnce()
    expect(currentMount).toHaveBeenCalledOnce()
    expect(oldMount).not.toHaveBeenCalled()
    expect(owner.dispose).not.toHaveBeenCalled()
    lifetime.dispose()
  })

  it('disposes a late owner once when the page closes during asynchronous startup', async () => {
    const owner = { dispose: vi.fn() }
    const startup = Promise.withResolvers<typeof owner>()
    const lifetime = createApplicationLifetime(() => startup.promise)
    const mount = vi.fn(() => vi.fn())
    const pending = lifetime.refresh(async () => mount)
    lifetime.dispose()
    startup.resolve(owner)
    await pending
    lifetime.dispose()
    expect(owner.dispose).toHaveBeenCalledOnce()
    expect(mount).not.toHaveBeenCalled()
  })

  it('ignores a failed obsolete HMR import while retaining the latest working presentation', async () => {
    const failed = Promise.withResolvers<() => () => void>()
    const owner = { dispose: vi.fn() }
    const lifetime = createApplicationLifetime(async () => owner)
    const cleanup = vi.fn()
    const previous = lifetime.refresh(() => failed.promise)
    await lifetime.refresh(async () => () => cleanup)
    failed.reject(new Error('obsolete module'))
    await expect(previous).resolves.toBeUndefined()
    expect(lifetime.hasPresentation()).toBe(true)
    expect(cleanup).not.toHaveBeenCalled()
    lifetime.dispose()
  })

  it('disposes the owner even when removing the presentation fails', async () => {
    const owner = { dispose: vi.fn() }
    const lifetime = createApplicationLifetime(async () => owner)
    await lifetime.refresh(async () => () => () => {
      throw new Error('unmount failed')
    })
    expect(() => lifetime.dispose()).toThrow('unmount failed')
    expect(lifetime.hasPresentation()).toBe(false)
    expect(owner.dispose).toHaveBeenCalledOnce()
    lifetime.dispose()
    expect(owner.dispose).toHaveBeenCalledOnce()
  })

  it('stops a replacement when unmounting the old view closes the page', async () => {
    const owner = { dispose: vi.fn() }
    const lifetime = createApplicationLifetime(async () => owner)
    const remove = vi.fn(() => lifetime.dispose())
    await lifetime.refresh(async () => () => remove)
    const mount = vi.fn(() => vi.fn())
    await lifetime.refresh(async () => mount)
    expect(remove).toHaveBeenCalledOnce()
    expect(mount).not.toHaveBeenCalled()
    expect(owner.dispose).toHaveBeenCalledOnce()
  })
})
