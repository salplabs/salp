import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { createWorkbenchHost, initialWorkbenchSnapshot } from './host.ts'

test('publishes new snapshots by reference without traversing their view data', () => {
  const host = createWorkbenchHost()
  const initial = host.getSnapshot()
  let updates = 0
  const stop = host.subscribe(() => {
    updates++
  })
  host.publish(initial)
  assert.equal(host.getSnapshot(), initial)
  assert.equal(updates, 0)

  const ready = { ...initial, ready: true }
  host.publish(ready)
  assert.equal(host.getSnapshot(), ready)
  assert.equal(updates, 1)
  const replacement = { ...ready }
  host.publish(replacement)
  assert.equal(host.getSnapshot(), replacement)
  assert.equal(updates, 2)
  const unobserved = {
    ...ready,
    get explorer() {
      throw new Error('Host must not traverse an Explorer snapshot')
    }
  }
  host.publish(unobserved)
  assert.equal(host.getSnapshot(), unobserved)
  assert.equal(updates, 3)

  stop()
  stop()
  host.publish({ ...ready, dirtyCount: 1 })
  assert.equal(updates, 3)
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
  host.publish({ ...host.getSnapshot(), ready: true })
  host.commands.runAction('work.save')
  const second = handlers('second')
  const detachSecond = host.attach(second)
  detachFirst()
  assert.equal(host.getSnapshot().ready, true)
  host.commands.selectNavigation('primary:1')
  host.commands.setOutputSize(320)
  assert.deepEqual(calls, [
    ['first', 'runAction', 'work.save'],
    ['second', 'selectNavigation', 'primary:1'],
    ['second', 'setOutputSize', 320]
  ])

  detachSecond()
  assert.equal(host.getSnapshot().ready, false)
  host.commands.runAction('work.save')
  assert.equal(calls.length, 3)
})

test('subscribers can remove themselves during publication', () => {
  const host = createWorkbenchHost()
  const calls = []
  const stop = host.subscribe(() => {
    calls.push('first')
    stop()
  })
  host.subscribe(() => {
    calls.push('second')
  })
  host.publish({ ...host.getSnapshot(), ready: true })
  host.publish({ ...host.getSnapshot(), dirtyCount: 2 })
  assert.deepEqual(calls, ['first', 'second', 'second'])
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
  host.publish({ ...initialWorkbenchSnapshot(), ready: true })
  assert.equal(host.getSidebarServices(), first)
  const stopSecond = host.attach({}, second)
  stopFirst()
  assert.equal(host.getSidebarServices(), second)
  assert.equal(host.getSnapshot().ready, true)
  let disposed = false
  host.subscribe(() => {
    disposed = host.getSidebarServices() === null && host.getSnapshot().ready === false
  })
  stopSecond()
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
  host.publish({ ...initialWorkbenchSnapshot(), ready: true })
  detachFirst()
  assert.equal(host.getPanelCommands(), second.panels)
  assert.equal(host.getEditorServices(), second.editor)
  let fullyDetached = false
  host.subscribe(() => {
    fullyDetached =
      !host.getSnapshot().ready &&
      host.getPanelCommands() === null &&
      host.getEditorServices() === null
  })
  detachSecond()
  assert.equal(fullyDetached, true)
})
