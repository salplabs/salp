import { createSignal } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import {
  useDirtyWorkspaceGuard,
  type DirtyGuardRequest
} from '~/composables/useDirtyWorkspaceGuard'
import { createDesktopClose } from './desktop'

function fixture(pending = false) {
  const events: string[] = []
  const typing = Promise.withResolvers<string>()
  const [, setRequest] = createSignal<DirtyGuardRequest | null>(null)
  let buffer = ''
  let document = ''
  let saved = ''
  const guard = useDirtyWorkspaceGuard({
    writeRequest: setRequest,
    hasPendingEdits: () => pending,
    dirtyCount: () => Number(document !== saved)
  })
  const close = createDesktopClose(
    {
      documents: {
        tabs: () => [{ id: 'one' }, { id: 'two' }],
        controller: {
          async flush() {
            events.push('controller')
            document = buffer
          }
        }
      },
      async flushTab(id) {
        events.push(id)
        if (id === 'one') buffer = await typing.promise
      },
      confirmLeave(...args) {
        events.push('ask')
        return guard.confirmLeave(...args)
      },
      async saveAllDirty() {
        events.push('save')
        saved = document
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
  return { ...close, events, typing, guard, saved: () => saved }
}

it('waits for pending typing in every tab before deciding whether quitting needs a save', async () => {
  const f = fixture()
  const quitting = f.requestClose()
  await Promise.resolve()
  expect(f.events).toEqual(['one', 'two'])
  f.typing.resolve('last character')
  await vi.waitFor(() => expect(f.guard.currentRequest()?.title).toBe('Quit Salp IDE'))
  expect(f.events).toEqual(['one', 'two', 'controller', 'ask'])
  f.guard.currentRequest()!.resolve('save')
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
  const restart = f.prepareRestart()
  expect(f.guard.currentRequest()?.title).toBe('Update Salp IDE')
  f.guard.currentRequest()!.resolve('cancel')
  await expect(restart).resolves.toBe(false)
  expect(f.events).toEqual(['ask'])
})

it('asks before flushing for an update and waits for all edits before restarting', async () => {
  const f = fixture()
  const restart = f.prepareRestart()
  expect(f.events).toEqual(['ask'])
  f.typing.resolve('')
  await expect(restart).resolves.toBe(true)
  expect(f.events).toEqual(['ask', 'one', 'two', 'controller'])
})
