import { afterEach, expect, it, vi } from 'vitest'
import { createClosing } from '~/files/closing'
import { createIdeDocuments } from '../../test/workspace'
import { createLifetime } from '~/shared/owner'
import { createNativeUpdater } from '~/shell/useNativeUpdate'
import { createTaskProgress } from '~/shell/taskProgress'
import { createToastQueue } from '~/shell/notifications/useToast'
import { createDesktopClose } from './desktop'

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})

/** Two open tabs. The pane of the first one still has the text that `typing` resolves with. */
function fixture(pending = false) {
  const scope = createLifetime()
  const documents = scope.run(createIdeDocuments)
  disposers.push(async () => {
    scope.dispose()
    await documents.dispose()
  })
  const [one, two] = ['one', 'two'].map(
    path => documents.open({ path, content: '', preview: false }).tab
  )
  const events: string[] = []
  const typing = Promise.withResolvers<string>()
  const document = documents.getResource('one')!
  let saved = ''
  const flush = documents.controller.flush.bind(documents.controller)
  vi.spyOn(documents.controller, 'flush').mockImplementation(async () => {
    events.push('controller')
    await flush()
  })
  const closing = scope.run(() =>
    createClosing({
      lifetime: { onEnd: documents.subscribeActivation },
      workspace: { setClosing() {} },
      documents,
      editor: {
        async flushTab(id) {
          events.push(id === one!.id ? 'one' : 'two')
          if (id === one!.id) await document.commit(await typing.promise)
        },
        hasUnfinishedEditsNow: () => pending,
        inputsNow: () => new Map(pending ? [[two!.id, '']] : []),
        formatForSave: async () => false,
        closeFile: async () => {},
        captureRevert: () => null,
        async saveAll() {
          events.push('save')
          saved = document.snapshot().source
          document.markClean()
        }
      },
      recovery: {
        checkpoint: async () => {},
        discard: async () => {},
        resumeDiscarded: async () => {
          events.push('resume')
        },
        storeNow: async () => {}
      },
      flushOverlays: async () => {},
      toast: { add: () => events.push('error') }
    })
  )
  const close = createDesktopClose(
    {
      closing: {
        flushEdits: closing.flushEdits,
        confirmLeave(...args) {
          events.push('ask')
          return closing.confirmLeave(...args)
        }
      },
      async clear() {
        events.push('clear')
      },
      async disconnect() {
        events.push('disconnect')
      },
      toast: { add: () => events.push('error') }
    },
    {
      async setNativeWindowVisible(visible) {
        events.push(visible ? 'show' : 'hide')
      },
      async resolveNativeClose(allow) {
        events.push(allow ? 'exit' : 'stay')
      }
    }
  )
  return { ...close, documents, events, typing, closing, saved: () => saved }
}

it('waits for pending typing in every tab before deciding whether quitting needs a save', async () => {
  const f = fixture()
  const quitting = f.requestClose()
  await Promise.resolve()
  expect(f.events).toEqual(['one', 'two'])
  f.typing.resolve('last character')
  await vi.waitFor(() => expect(f.closing.questionNow()?.title).toBe('Quit Salp IDE'))
  expect(f.events).toEqual(['one', 'two', 'controller', 'ask'])
  void f.closing.answer('save')
  await quitting
  expect(f.saved()).toBe('last character')
  expect(f.events).toEqual([
    'one',
    'two',
    'controller',
    'ask',
    'save',
    'hide',
    'clear',
    'disconnect',
    'exit'
  ])
})

it('refuses to quit if a pane cannot finish typing', async () => {
  const f = fixture()
  const quitting = f.requestClose()
  f.typing.reject(new Error('flush failed'))
  await quitting
  expect(f.events).toEqual(['one', 'two', 'error', 'stay'])
})

it('leaves the panes alone when an update is cancelled', async () => {
  const f = fixture(true)
  const restart = f.prepareRestart(async () => true)
  expect(f.closing.questionNow()?.title).toBe('Update Salp IDE')
  void f.closing.answer('cancel')
  await expect(restart).resolves.toBe(false)
  expect(f.events).toEqual(['ask'])
})

it('asks before flushing for an update and waits for all edits before restarting', async () => {
  const f = fixture()
  const restart = f.prepareRestart(async () => true)
  expect(f.events).toEqual(['ask'])
  f.typing.resolve('')
  await expect(restart).resolves.toBe(true)
  expect(f.events).toEqual(['ask', 'one', 'two', 'controller'])
})

it('asks again about edits that the panes hand over before an update', async () => {
  const f = fixture()
  const restart = f.prepareRestart(async () => true)
  f.typing.resolve('typed')
  await vi.waitFor(() => expect(f.closing.questionNow()?.title).toBe('Update Salp IDE'))
  void f.closing.answer('save')
  await expect(restart).resolves.toBe(true)
  expect(f.saved()).toBe('typed')
})

it.each(['failure', 'changed release'])(
  'resumes recovery after restart stops (%s)',
  async reason => {
    const f = fixture()
    f.typing.resolve('')
    await f.documents.getResource('two')!.commit('edited')
    const install = vi.fn(async () => {
      throw new Error('failed')
    })
    const updater = createNativeUpdater({
      check: async channel => ({
        version: channel === 'stable' ? '2' : '3',
        currentVersion: '1',
        channel,
        notes: null,
        downgrade: false
      }),
      checkVersion: vi.fn(),
      download: async () => {},
      install,
      prepareRestart: f.prepareRestart,
      toast: createToastQueue(),
      tasks: createTaskProgress({ intervalMs: 0 })
    })
    await updater.check('stable')
    await updater.download()
    const restart = updater.restart()
    if (reason === 'changed release') await updater.check('beta')
    void f.closing.answer('discard')
    await restart
    expect(install).toHaveBeenCalledTimes(reason === 'failure' ? 1 : 0)
    await f.documents.getResource('one')!.commit('later')
    const cancelled = f.closing.withDirtyGuard(async () => {})
    void f.closing.answer('discard')
    await cancelled
    expect(f.events.filter(event => event === 'resume')).toHaveLength(2)
  }
)
