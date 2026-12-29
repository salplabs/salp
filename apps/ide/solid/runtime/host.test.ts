import assert from 'node:assert/strict'
import { createEffect, createRoot, createSignal, flush } from '@solidjs/signals'
import { test } from 'vite-plus/test'
import { createWorkbenchHost, initialWorkbenchState } from './host.ts'

/** Follows one read, like a component would. */
function follow(read) {
  const seen = []
  const stop = createRoot(dispose => {
    createEffect(read, value => void seen.push(value))
    return dispose
  })
  flush()
  return { seen, stop }
}

test('a reader of one field runs only when that field changes', () => {
  const host = createWorkbenchHost()
  const dirty = createSignal(0)
  host.show({
    ...initialWorkbenchState(),
    get dirtyCount() {
      return dirty[0]()
    },
    get explorer() {
      throw new Error('Showing a state must not read it')
    }
  })
  const count = follow(() => host.state.dirtyCount)
  let reads = 0
  const ready = follow(() => {
    reads++
    return host.state.ready
  })
  dirty[1](2)
  flush()
  assert.deepEqual(count.seen, [0, 2])
  assert.equal(reads, 1)
  count.stop()
  ready.stop()
})

test('stable commands delegate only to the current live session', () => {
  const host = createWorkbenchHost()
  const calls = []
  const handlers = name =>
    new Proxy(
      {},
      {
        get:
          (_, operation) =>
          (...args) =>
            calls.push([name, operation, ...args])
      }
    )
  // Rendering the Solid shell before the canonical session is mounted is harmless.
  host.commands.openFolder()
  assert.deepEqual(calls, [])

  const first = handlers('first')
  const detachFirst = host.attach(first)
  host.show({ ...host.state, ready: true })
  flush()
  host.commands.runAction('work.save')
  const second = handlers('second')
  const detachSecond = host.attach(second)
  detachFirst()
  assert.equal(host.state.ready, true)
  host.commands.selectNavigation('primary:1')
  host.commands.setOutputSize(320)
  assert.deepEqual(calls, [
    ['first', 'runAction', 'work.save'],
    ['second', 'selectNavigation', 'primary:1'],
    ['second', 'setOutputSize', 320]
  ])

  detachSecond()
  flush()
  assert.equal(host.state.ready, false)
  host.commands.runAction('work.save')
  assert.equal(calls.length, 3)
})

test('commands return synchronous menu data and drag paths without copying their results', () => {
  const host = createWorkbenchHost()
  assert.deepEqual(host.commands.prepareExplorerMenu(null, []), [])
  assert.deepEqual(host.commands.prepareOpenEditorsMenu(null, []), [])
  assert.equal(host.commands.beginExplorerDrag('missing', []), null)
  const menu = [[{ id: 'open', label: 'Open', disabled: false, kbds: [] }]]
  const drag = { paths: ['one.json'] }
  const received = []
  const stop = host.attach({
    prepareExplorerMenu: (...args) => {
      received.push(args)
      return menu
    },
    beginExplorerDrag: (...args) => {
      received.push(args)
      return drag
    }
  })
  assert.equal(host.commands.prepareExplorerMenu('file:one', ['file:one']), menu)
  assert.deepEqual(received, [['file:one', ['file:one']]])
  assert.equal(host.commands.beginExplorerDrag('file:one', ['file:one']), drag)
  assert.deepEqual(received[1], ['file:one', ['file:one']])
  stop()
  assert.deepEqual(host.commands.prepareExplorerMenu('file:one', []), [])
  assert.equal(host.commands.beginExplorerDrag('file:one', []), null)
})

test('sidebar services follow the current session and detach readiness without clearing newer services', () => {
  const host = createWorkbenchHost()
  assert.equal(host.getSidebarServices(), null)
  const first = { getGit: () => ({ session: 'first' }) }
  const second = { getGit: () => ({ session: 'second' }) }
  const stopFirst = host.attach({}, first)
  host.show({ ...initialWorkbenchState(), ready: true })
  flush()
  assert.equal(host.getSidebarServices(), first)
  const stopSecond = host.attach({}, second)
  stopFirst()
  assert.equal(host.getSidebarServices(), second)
  assert.equal(host.state.ready, true)
  let disposed = false
  const ready = follow(() => {
    disposed = !host.state.ready && host.getSidebarServices() === null
  })
  stopSecond()
  flush()
  ready.stop()
  assert.equal(disposed, true)
  assert.equal(host.getSidebarServices(), null)
  stopSecond()
  assert.equal(host.getSidebarServices(), null)
})

test('native panel and editor services belong only to the current attached session', () => {
  const host = createWorkbenchHost()
  assert.equal(host.getPanelCommands(), null)
  assert.equal(host.getEditorServices(), null)
  const first = { panels: { session: 'first' }, editor: { session: 'first' } }
  const second = { panels: { session: 'second' }, editor: { session: 'second' } }
  const detachFirst = host.attach({}, undefined, first)
  assert.equal(host.getPanelCommands(), first.panels)
  assert.equal(host.getEditorServices(), first.editor)
  const detachSecond = host.attach({}, undefined, second)
  host.show({ ...initialWorkbenchState(), ready: true })
  flush()
  detachFirst()
  assert.equal(host.getPanelCommands(), second.panels)
  assert.equal(host.getEditorServices(), second.editor)
  let fullyDetached = false
  const ready = follow(() => {
    fullyDetached =
      !host.state.ready && host.getPanelCommands() === null && host.getEditorServices() === null
  })
  detachSecond()
  flush()
  ready.stop()
  assert.equal(fullyDetached, true)
})
