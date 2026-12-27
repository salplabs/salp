import { createSignal } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'

import { useDirtyWorkspaceGuard, type DirtyGuardRequest } from './useDirtyWorkspaceGuard'

describe('useDirtyWorkspaceGuard', () => {
  it('retains the original confirmation and blocks competing leave during its save', async () => {
    const request = createSignal<DirtyGuardRequest | null>(null)
    const dirtyCount = createSignal(1)
    const guard = useDirtyWorkspaceGuard({ request, dirtyCount: dirtyCount[0] })
    const saved = Promise.withResolvers<undefined>()
    const save = vi.fn(async () => {
      await saved.promise
      dirtyCount[1](() => 0)
    })
    const first = guard.confirmLeave('Switch project', 'Save first?', save)
    const original = guard.currentRequest()
    await expect(guard.confirmLeave('Quit')).resolves.toBe(false)
    await expect(guard.prompt('Revert', 'Discard?')).resolves.toBe('cancel')
    expect(guard.currentRequest()).toBe(original)
    original!.resolve('save')
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
    expect(guard.currentRequest()).toBeNull()
    await expect(guard.confirmLeave('Quit')).resolves.toBe(false)
    saved.resolve(undefined)
    await expect(first).resolves.toBe(true)
    await expect(guard.confirmLeave('Quit')).resolves.toBe(true)
  })

  it('allows another confirmation after saving throws', async () => {
    const request = createSignal<DirtyGuardRequest | null>(null)
    const guard = useDirtyWorkspaceGuard({ request, dirtyCount: createSignal(1)[0] })
    const first = guard.confirmLeave('Quit', 'Save?', async () => {
      throw new Error('write failed')
    })
    guard.currentRequest()!.resolve('save')
    await expect(first).rejects.toThrow('write failed')
    const next = guard.confirmLeave('Quit')
    guard.currentRequest()!.resolve('cancel')
    await expect(next).resolves.toBe(false)
  })

  it('allows leave immediately when nothing is dirty', async () => {
    const request = createSignal<DirtyGuardRequest | null>(null)
    const guard = useDirtyWorkspaceGuard({
      dirtyCount: createSignal(0)[0],
      request
    })
    await expect(guard.confirmLeave()).resolves.toBe(true)
    expect(guard.currentRequest()).toBeNull()
  })

  it('treats accepted pane edits as dirty before their resource revision publishes', async () => {
    const request = createSignal<DirtyGuardRequest | null>(null)
    let pendingEdits = true
    const guard = useDirtyWorkspaceGuard({
      dirtyCount: createSignal(0)[0],
      request,
      hasPendingEdits: () => pendingEdits
    })
    expect(guard.hasDirty()).toBe(true)
    const leaving = guard.confirmLeave('Switch project')
    expect(guard.currentRequest()).not.toBeNull()
    guard.currentRequest()!.resolve('cancel')
    await expect(leaving).resolves.toBe(false)
    pendingEdits = false
    expect(guard.hasDirty()).toBe(false)
  })

  it('blocks leave on cancel and continues after discard', async () => {
    const request = createSignal<null | {
      resolve: (action: 'save' | 'discard' | 'cancel') => void
    }>(null)
    const guard = useDirtyWorkspaceGuard({
      dirtyCount: createSignal(2)[0],
      request: request as never
    })

    const pending = guard.confirmLeave()
    expect(guard.currentRequest()).not.toBeNull()
    guard.currentRequest()!.resolve('cancel')
    await expect(pending).resolves.toBe(false)

    const pendingDiscard = guard.confirmLeave()
    guard.currentRequest()!.resolve('discard')
    await expect(pendingDiscard).resolves.toBe(true)
  })

  it('saves before leaving and blocks if dirty remains', async () => {
    const dirtyCount = createSignal(1)
    const request = createSignal<null | {
      resolve: (action: 'save' | 'discard' | 'cancel') => void
    }>(null)
    const guard = useDirtyWorkspaceGuard({
      dirtyCount: dirtyCount[0],
      request: request as never
    })
    const onSaveAll = vi.fn(async () => {
      // simulate failed save — still dirty
    })

    const pending = guard.confirmLeave('t', 'd', onSaveAll)
    guard.currentRequest()!.resolve('save')
    await expect(pending).resolves.toBe(false)
    expect(onSaveAll).toHaveBeenCalled()

    const onSaveOk = vi.fn(async () => {
      dirtyCount[1](() => 0)
    })
    const pendingOk = guard.confirmLeave('t', 'd', onSaveOk)
    guard.currentRequest()!.resolve('save')
    await expect(pendingOk).resolves.toBe(true)
  })

  it('waits for a delayed Save All before allowing leave', async () => {
    const dirtyCount = createSignal(2)
    const request = createSignal<null | {
      resolve: (action: 'save' | 'discard' | 'cancel') => void
    }>(null)
    const guard = useDirtyWorkspaceGuard({
      dirtyCount: dirtyCount[0],
      request: request as never
    })

    let finishSave: (() => void) | undefined
    const saveStarted = Promise.withResolvers<undefined>()
    const onSaveAll = vi.fn(async () => {
      saveStarted.resolve(undefined)
      await new Promise<void>(resolve => {
        finishSave = resolve
      })
      dirtyCount[1](() => 0)
    })

    const pending = guard.confirmLeave('Unsaved changes', 'Save before leaving?', onSaveAll)
    guard.currentRequest()!.resolve('save')
    await saveStarted.promise

    let settled: boolean | undefined
    void pending.then(ok => {
      settled = ok
    })
    await Promise.resolve()
    expect(settled).toBeUndefined()
    expect(onSaveAll).toHaveBeenCalledTimes(1)

    finishSave?.()
    await expect(pending).resolves.toBe(true)
    expect(settled).toBe(true)
    expect(dirtyCount[0]()).toBe(0)
  })

  it('blocks leave when delayed Save All finishes but new edits remain dirty', async () => {
    const dirtyCount = createSignal(1)
    const request = createSignal<null | {
      resolve: (action: 'save' | 'discard' | 'cancel') => void
    }>(null)
    const guard = useDirtyWorkspaceGuard({
      dirtyCount: dirtyCount[0],
      request: request as never
    })

    let finishSave: (() => void) | undefined
    const onSaveAll = vi.fn(async () => {
      await new Promise<void>(resolve => {
        finishSave = resolve
      })
      // Persistence completed for the previous revision, but a later edit kept
      // the workspace dirty — leave must stay blocked.
      dirtyCount[1](() => 1)
    })

    const pending = guard.confirmLeave('t', 'd', onSaveAll)
    guard.currentRequest()!.resolve('save')
    await vi.waitFor(() => expect(finishSave).toBeDefined())
    finishSave?.()
    await expect(pending).resolves.toBe(false)
    expect(onSaveAll).toHaveBeenCalledTimes(1)
  })

  it('can require an explicit discard without offering save', async () => {
    const request = createSignal<null | {
      allowSave?: boolean
      resolve: (action: 'save' | 'discard' | 'cancel') => void
    }>(null)
    const guard = useDirtyWorkspaceGuard({
      dirtyCount: createSignal(1)[0],
      request: request as never
    })

    const pending = guard.confirmLeave('Revert changes', 'Discard changes?', undefined, false)

    expect(guard.currentRequest()?.allowSave).toBe(false)
    guard.currentRequest()!.resolve('discard')
    await expect(pending).resolves.toBe(true)
  })
})
