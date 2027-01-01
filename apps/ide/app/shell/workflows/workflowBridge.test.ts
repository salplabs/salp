import { trackLifetimes } from '../../../test/lifetimes'
import { whenSettled } from '~/shared/settled'
import { Cell } from '~/shared/cell'

import { describe, expect, it, vi } from 'vitest'
import { useWorkbenchWorkflows, type WorkflowSource } from './workflowBridge'

type Unsaved = NonNullable<ReturnType<WorkflowSource['unsaved']>>
type Setup = NonNullable<ReturnType<WorkflowSource['setup']>>

const newLifetime = trackLifetimes()

function question(change: Partial<Unsaved> = {}): Unsaved {
  return {
    id: {},
    title: 'Switch project',
    description: 'Save before switching?',
    allowSave: true,
    files: [],
    drafts: [],
    isBusy: false,
    ...change
  }
}

/** A source that takes an answer as the real one does: the question is gone or busy at once. */
function fixture() {
  const unsaved = new Cell<Unsaved | null>(null)
  const setup = new Cell<Setup | null>(null)
  const answer = vi.fn<WorkflowSource['answer']>(() => {
    const { now } = unsaved
    unsaved.set(now?.batch ? { ...now, isBusy: true } : null)
  })
  const scope = newLifetime()
  const bridge = scope.run(() =>
    useWorkbenchWorkflows({
      unsaved: () => unsaved.value,
      setup: () => setup.value,
      current: () => ({ unsaved: unsaved.now, setup: setup.now }),
      answer,
      displayPath: path => path
    })
  )
  const requestNow = async () => {
    await whenSettled()
    return bridge.requests()[0]
  }
  return { unsaved, setup, answer, scope, requestNow, resolve: bridge.commands.resolveWorkflow }
}

describe('workflow ticket bridge', () => {
  it('keeps the ticket while a question about tabs changes, and rejects it for another one', async () => {
    const test = fixture()
    const id = {}
    const batch = ['one', 'two']
    test.unsaved.set(question({ id, batch, files: ['BP/one.json', 'RP/two.json'] }))
    const first = (await test.requestNow())!
    expect(first).toMatchObject({ staysOpen: true, files: ['BP/one.json', 'RP/two.json'] })
    test.unsaved.set(question({ id, batch, files: ['RP/two.json'], isBusy: true }))
    expect(await test.requestNow()).toMatchObject({
      id: first.id,
      busy: true,
      files: ['RP/two.json']
    })
    test.unsaved.set(question({ batch }))
    test.resolve(first.id, 'discard')
    expect(test.answer).not.toHaveBeenCalled()
    const second = (await test.requestNow())!
    expect(second.id).not.toBe(first.id)
    test.unsaved.set(question())
    test.resolve(second.id, 'save')
    expect(test.answer).not.toHaveBeenCalled()
  })

  it('rejects invalid choices and unavailable saves, and passes on one answer per question', async () => {
    const test = fixture()
    test.unsaved.set(question({ title: 'Discard edits', allowSave: false }))
    const { id, allowSave } = (await test.requestNow())!
    expect(allowSave).toBe(false)
    test.resolve(id, 'save')
    test.resolve(id, 'create')
    expect(test.answer).not.toHaveBeenCalled()
    test.resolve(id, 'cancel')
    test.resolve(id, 'discard')
    expect(test.answer).toHaveBeenCalledExactlyOnceWith('cancel')
  })

  it('answers a folder setup once, and only with create or cancel', async () => {
    const test = fixture()
    const resolve = vi.fn(() => test.setup.set(null))
    test.setup.set({ name: 'Ruby', packs: ['Ruby BP', 'Ruby RP'], resolve })
    const setup = (await test.requestNow())!
    expect(setup).toMatchObject({
      kind: 'setup',
      title: 'Set up “Ruby”?',
      files: ['Ruby BP', 'Ruby RP']
    })
    test.resolve(setup.id, 'discard')
    expect(resolve).not.toHaveBeenCalled()
    test.resolve(setup.id, 'create')
    test.resolve(setup.id, 'cancel')
    expect(resolve).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('lists tabs whose input is in no file after the files', async () => {
    const test = fixture()
    test.unsaved.set(question({ batch: ['a', 'b'], files: ['a.json'], drafts: ['Create Feature'] }))
    expect((await test.requestNow())?.files).toEqual(['a.json', 'Create Feature'])
  })

  it('blocks busy and duplicate answers, then permits a failed save to be retried', async () => {
    const test = fixture()
    const asked = question({ batch: ['one'], files: ['one.json'] })
    test.unsaved.set({ ...asked, isBusy: true })
    const { id } = (await test.requestNow())!
    test.resolve(id, 'cancel')
    test.resolve(id, 'save')
    expect(test.answer).not.toHaveBeenCalled()
    test.unsaved.set(asked)
    // Before the dialog has followed.
    for (const choice of ['save', 'cancel', 'discard', 'save'] as const) test.resolve(id, choice)
    expect(test.answer).toHaveBeenCalledExactlyOnceWith('save')
    expect(await test.requestNow()).toMatchObject({ id, busy: true })
    test.unsaved.set(asked)
    expect(await test.requestNow()).toMatchObject({ id, busy: false })
    test.resolve(id, 'save')
    expect(test.answer.mock.calls).toEqual([['save'], ['save']])
  })

  it('resolves nothing after scope disposal', async () => {
    const test = fixture()
    test.unsaved.set(question())
    const { id } = (await test.requestNow())!
    test.scope.dispose()
    test.resolve(id, 'cancel')
    expect(test.answer).not.toHaveBeenCalled()
  })
})
