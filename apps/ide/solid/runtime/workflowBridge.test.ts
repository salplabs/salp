import { trackLifetimes } from '../../test/lifetimes'
import { whenSettled } from '~/runtime/settled'
import { createSignal } from '@solidjs/signals'

import { describe, expect, it, vi } from 'vitest'
import { useWorkbenchWorkflows, type WorkflowSource } from './workflowBridge'

const newLifetime = trackLifetimes()
function fixture() {
  const [dirty, writeDirty] = createSignal<ReturnType<WorkflowSource['dirty']>>(null)
  const [close, writeClose] = createSignal<ReturnType<WorkflowSource['close']>>(null)
  const [setup, writeSetup] = createSignal<ReturnType<WorkflowSource['setup']>>(null)
  let currentSetup: ReturnType<WorkflowSource['setup']> = null
  let currentDirty: ReturnType<WorkflowSource['dirty']> = null
  let currentClose: ReturnType<WorkflowSource['close']> = null
  const setDirty = (value: typeof currentDirty) => {
    currentDirty = value
    writeDirty(() => value)
  }
  const setClose = (value: typeof currentClose) => {
    currentClose = value
    writeClose(() => value)
  }
  const setSetup = (value: typeof currentSetup) => {
    currentSetup = value
    writeSetup(() => value)
  }
  const resolveDirty = vi.fn<WorkflowSource['resolveDirty']>()
  const resolveClose = vi.fn<WorkflowSource['resolveClose']>()
  const scope = newLifetime()
  const bridge = scope.run(() =>
    useWorkbenchWorkflows({
      dirty: () => dirty(),
      // WorkbenchHost creates a fresh projection on every read; only the payload token is stable.
      close: () => (close() ? { ...close() } : null),
      setup: () => setup(),
      current: () => ({ dirty: currentDirty, close: currentClose, setup: currentSetup }),
      resolveDirty,
      resolveClose
    })
  )!
  return {
    dirty,
    close,
    setDirty,
    setClose,
    setSetup,
    resolveDirty,
    resolveClose,
    scope,
    bridge
  }
}

describe('workflow ticket bridge', () => {
  it('retains close tickets across live busy/file projections and rejects replaced request tickets', async () => {
    const test = fixture()
    const token = {}
    test.setClose({ token, busy: false, files: ['BP/one.json', 'RP/two.json'], count: 2 })
    await whenSettled()
    const first = test.bridge.requests()[0]!
    test.setClose({ token, busy: true, files: ['RP/two.json'], count: 1 })
    await whenSettled()
    expect(test.bridge.requests()[0]).toMatchObject({
      id: first.id,
      busy: true,
      files: ['RP/two.json'],
      description: 'Do you want to save 1 unsaved file?'
    })
    test.setClose({ ...test.close()!, token: {}, busy: false })
    test.bridge.commands.resolveWorkflow(first.id, 'discard')
    expect(test.resolveClose).not.toHaveBeenCalled()
    await whenSettled()
    expect(test.bridge.requests()[0]!.id).not.toBe(first.id)
    test.setDirty({ title: 'Switch project', description: 'Save before switching?' })
    await whenSettled()
    const dirty = test.bridge.requests().find(request => request.kind === 'dirty')!
    test.setDirty({ ...test.dirty()! })
    test.bridge.commands.resolveWorkflow(dirty.id, 'save')
    expect(test.resolveDirty).not.toHaveBeenCalled()
  })

  it('rejects invalid choices and unavailable saves, and admits one response per one-shot request', async () => {
    const test = fixture()
    test.setDirty({ title: 'Discard edits', description: 'Revert all edits?', allowSave: false })
    await whenSettled()
    const dirty = test.bridge.requests()[0]!
    expect(dirty.allowSave).toBe(false)
    test.bridge.commands.resolveWorkflow(dirty.id, 'save')
    expect(test.resolveDirty).not.toHaveBeenCalled()
    test.bridge.commands.resolveWorkflow(dirty.id, 'cancel')
    test.bridge.commands.resolveWorkflow(dirty.id, 'discard')
    expect(test.resolveDirty).toHaveBeenCalledExactlyOnceWith('cancel')
  })

  it('answers a folder setup once, and only with create or cancel', async () => {
    const test = fixture()
    const resolve = vi.fn()
    test.setSetup({ name: 'Ruby', packs: ['Ruby BP', 'Ruby RP'], resolve })
    await whenSettled()
    const setup = test.bridge.requests()[0]!
    expect(setup).toMatchObject({
      kind: 'setup',
      title: 'Set up “Ruby”?',
      files: ['Ruby BP', 'Ruby RP']
    })
    test.bridge.commands.resolveWorkflow(setup.id, 'discard')
    expect(resolve).not.toHaveBeenCalled()
    test.bridge.commands.resolveWorkflow(setup.id, 'create')
    test.bridge.commands.resolveWorkflow(setup.id, 'cancel')
    expect(resolve).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('blocks busy and duplicate close actions, then permits a failed save to be retried', async () => {
    const test = fixture()
    const token = {}
    test.setClose({ token, busy: true, files: ['one.json'], count: 1 })
    await whenSettled()
    const id = test.bridge.requests()[0]!.id
    test.bridge.commands.resolveWorkflow(id, 'cancel')
    test.bridge.commands.resolveWorkflow(id, 'save')
    expect(test.resolveClose).not.toHaveBeenCalled()
    test.setClose({ ...test.close()!, busy: false })
    const write = Promise.withResolvers<void>()
    test.resolveClose.mockReturnValueOnce(write.promise)
    const saving = test.bridge.commands.resolveWorkflow(id, 'save')
    for (const choice of ['cancel', 'discard', 'save'] as const)
      test.bridge.commands.resolveWorkflow(id, choice)
    expect(test.resolveClose).toHaveBeenCalledExactlyOnceWith('save')
    await whenSettled()
    expect(test.bridge.requests()[0]).toMatchObject({ id, busy: true })
    write.reject(new Error('Disk is full'))
    await expect(saving).rejects.toThrow('Disk is full')
    await whenSettled()
    expect(test.bridge.requests()[0]).toMatchObject({ id, busy: false })
    await test.bridge.commands.resolveWorkflow(id, 'save')
    expect(test.resolveClose.mock.calls).toEqual([['save'], ['save']])
  })

  it('does not let an old completion release a replacement workflow or resolve after scope disposal', async () => {
    const test = fixture()
    const first = Promise.withResolvers<void>()
    const next = Promise.withResolvers<void>()
    test.setClose({ token: {}, busy: false, files: ['old.json'], count: 1 })
    test.resolveClose.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
    await whenSettled()
    const oldId = test.bridge.requests()[0]!.id
    const saving = test.bridge.commands.resolveWorkflow(oldId, 'save')
    test.setClose({ token: {}, busy: false, files: ['new.json'], count: 1 })
    await whenSettled()
    const newId = test.bridge.requests()[0]!.id
    const discarding = test.bridge.commands.resolveWorkflow(newId, 'discard')
    first.resolve()
    await saving
    await whenSettled()
    expect(test.bridge.requests()[0]).toMatchObject({ id: newId, busy: true })
    test.bridge.commands.resolveWorkflow(oldId, 'cancel')
    expect(test.resolveClose).toHaveBeenCalledTimes(2)
    test.scope.dispose()
    next.resolve()
    await discarding
    test.bridge.commands.resolveWorkflow(newId, 'cancel')
    expect(test.resolveClose).toHaveBeenCalledTimes(2)
  })
})
