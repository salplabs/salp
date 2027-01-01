import assert from 'node:assert/strict'
import { createEffect, createRoot, createSignal, flush } from '@solidjs/signals'
import { test } from 'vite-plus/test'
import { onCleanup } from '@solidjs/signals'
import { createWorkbenchHost, type WorkbenchHost } from './host'
import { initialWorkbenchState } from './host.fixture'

function extensions(dispose = () => {}) {
  return { dispose } as Parameters<typeof createWorkbenchHost>[0]
}

/** Follows one read, like a component would. */
function follow<T>(read: () => T) {
  const seen: T[] = []
  const stop = createRoot(dispose => {
    createEffect(read, value => void seen.push(value))
    return dispose
  })
  flush()
  return { seen, stop }
}

test('a reader of one field runs only when that field changes', () => {
  const [dirty, setDirty] = createSignal(0)
  const owner = createWorkbenchHost(extensions(), () => ({
    commands: {} as WorkbenchHost['commands'],
    state: {
      ...initialWorkbenchState(),
      get dirtyCount() {
        return dirty()
      },
      get explorer(): never {
        throw new Error('Showing a state must not read it')
      }
    }
  }))
  const { host } = owner
  const count = follow(() => host.state.dirtyCount)
  let reads = 0
  const platform = follow(() => {
    reads++
    return host.state.platform
  })
  setDirty(2)
  flush()
  assert.deepEqual(count.seen, [0, 2])
  assert.equal(reads, 1)
  count.stop()
  platform.stop()
  owner.dispose()
})

test('each window keeps its own commands and services until disposal', () => {
  const calls: unknown[][] = []
  function open(name: string) {
    const runtime = extensions(() => calls.push([name, 'extensions']))
    return createWorkbenchHost(runtime, current => {
      onCleanup(() => calls.push([name, 'session']))
      return {
        state: initialWorkbenchState(),
        getUiExtensions: () => current,
        commands: {
          runAction: id => void calls.push([name, id]),
          setOutputSize: size => void calls.push([name, size])
        } as WorkbenchHost['commands']
      }
    })
  }
  const first = open('first')
  const second = open('second')
  assert.notEqual(first.host.getUiExtensions!(), second.host.getUiExtensions!())
  first.host.commands.runAction('work.save')
  first.dispose()
  first.dispose()
  second.host.commands.setOutputSize(320)
  second.dispose()
  assert.deepEqual(calls, [
    ['first', 'work.save'],
    ['first', 'session'],
    ['first', 'extensions'],
    ['second', 320],
    ['second', 'session'],
    ['second', 'extensions']
  ])
})

test('a failed mount releases the partial session before its extensions', () => {
  const released: string[] = []
  assert.throws(
    () =>
      createWorkbenchHost(
        extensions(() => released.push('extensions')),
        () => {
          onCleanup(() => released.push('session'))
          throw new Error('failed')
        }
      ),
    /failed/
  )
  assert.deepEqual(released, ['session', 'extensions'])
})
