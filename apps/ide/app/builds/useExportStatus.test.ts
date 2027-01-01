import { createSignal } from '@solidjs/signals'
import { expect, it } from 'vitest'
import { trackLifetimes } from '../../test/lifetimes'
import { whenSettled } from '~/runtime/settled'
import { useExportStatus } from './useExportStatus'

const newLifetime = trackLifetimes()

function setup() {
  const [scope, setScope] = createSignal<string | null>('dev')
  const file = { revision: { value: 1 }, dirty: { value: false } }
  const owner = newLifetime()
  const status = owner.run(() =>
    useExportStatus({
      scope,
      resources: { list: () => [file], forPath: path => (path === 'a.json' ? [file] : []) }
    })
  )
  const deliver = (unsaved = true) => {
    const run = status.start()!
    run.takeProject(unsaved)
    run.delivered()
    run.end()
  }
  return { status, setScope, file, deliver, outdated: () => status.status()?.outdated }
}

it('is outdated once a save changes the project, until another export', async () => {
  const { status, deliver, outdated } = setup()
  status.changed('b.json')
  await whenSettled()
  expect(status.status()).toBeNull()
  deliver()
  await whenSettled()
  expect(outdated()).toBe(false)
  status.changed('b.json')
  await whenSettled()
  expect(outdated()).toBe(true)
  deliver()
  await whenSettled()
  expect(outdated()).toBe(false)
  // Changes that name no file, such as a rename, always count.
  status.changed()
  await whenSettled()
  expect(outdated()).toBe(true)
})

it('stays up to date when a save only writes an edit the export took in', async () => {
  const { status, file, deliver, outdated } = setup()
  file.revision.value = 2
  file.dirty.value = true
  deliver()
  status.changed('a.json')
  await whenSettled()
  expect(outdated()).toBe(false)
  file.revision.value = 3
  status.changed('a.json')
  await whenSettled()
  expect(outdated()).toBe(true)
  // An export of saved files leaves the edit out.
  deliver(false)
  status.changed('a.json')
  await whenSettled()
  expect(outdated()).toBe(true)
})

it('counts a save that lands while the export is made', async () => {
  const { status, outdated } = setup()
  const run = status.start()!
  run.takeProject(true)
  status.changed('b.json')
  run.delivered()
  run.end()
  await whenSettled()
  expect(outdated()).toBe(true)
})

it('belongs to the profile it was made with, and keeps the last one when an export fails', async () => {
  const { status, setScope, deliver, outdated } = setup()
  deliver()
  status.changed('b.json')
  status.start()!.end()
  await whenSettled()
  expect(outdated()).toBe(true)
  setScope('release')
  await whenSettled()
  expect(status.status()).toBeNull()
  setScope('dev')
  await whenSettled()
  expect(outdated()).toBe(true)
  status.forget()
  await whenSettled()
  expect(status.status()).toBeNull()
})

it('runs one export at a time', async () => {
  const { status } = setup()
  const run = status.start()!
  expect(status.busyNow()).toBe(true)
  expect(status.start()).toBeNull()
  run.end()
  expect(status.busyNow()).toBe(false)
  await whenSettled()
  expect(status.busy()).toBe(false)
  expect(status.start()).not.toBeNull()
})
