import { createRoot, createSignal, flush } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createCreationDialog } from './creationDialog'

function fixture() {
  const opened = { id: 'opened' } as OpenedProject
  const [project, setProject] = createSignal<OpenedProject | null>(opened)
  let current = opened
  const capture = () => {
    const captured = current
    return {
      project: captured,
      isCurrent: () => current === captured,
      assertCurrent() {
        if (current !== captured) throw new Error('Project operation is stale.')
      },
      run: (work: () => unknown) => work()
    }
  }
  const code = Promise.withResolvers<string>()
  const toast = { add: vi.fn() }
  const created = vi.fn()
  const dialog = createRoot(dispose => {
    onTestFinished(dispose)
    return createCreationDialog<{ path: string }, string>({
      load: () => code.promise,
      project,
      capture: () => capture() as never,
      failure: ({ path }) => ({ title: `Could not create ${path}` }),
      toast,
      created
    })
  })
  function openProject(next: OpenedProject) {
    current = next
    setProject(next)
  }
  const leaveProject = () => openProject({ id: 'other' } as OpenedProject)
  return { dialog, code, toast, created, leaveProject, returnToProject: () => openProject(opened) }
}

it('creates once, closes, then shows the files', async () => {
  const { dialog, code, created, toast } = fixture()
  const show = vi.fn(() => {
    flush()
    expect(dialog.isOpen()).toBe(false)
  })
  const create = vi.fn(async () => show)
  await dialog.submit(create)
  expect(create).not.toHaveBeenCalled()

  dialog.show({ path: 'stone' })
  flush()
  const first = dialog.request()
  const pending = dialog.submit(create)
  void dialog.submit(create)
  flush()
  expect(dialog.busy()).toBe(true)
  code.resolve('code')
  await pending
  flush()
  expect(create).toHaveBeenCalledExactlyOnceWith(
    'code',
    expect.objectContaining({ request: first })
  )
  expect(created).toHaveBeenCalledOnce()
  expect(show).toHaveBeenCalledOnce()
  expect(toast.add).not.toHaveBeenCalled()
  expect(dialog.busy()).toBe(false)
  // The request is kept while the window closes. Opening the dialog again creates a new one, which
  // resets the form.
  expect(dialog.request()).toBe(first)
  dialog.show({ path: 'stone' })
  flush()
  expect(dialog.request()).not.toBe(first)
})

it('stays open with the reason when creating fails, and forgets it for the next try', async () => {
  const { dialog, code, created, toast } = fixture()
  code.resolve('code')
  dialog.show({ path: 'stone' })
  await dialog.submit(async () => {
    throw new Error('Disk full')
  })
  flush()
  expect(dialog.isOpen()).toBe(true)
  expect(dialog.error()).toBe('Disk full')
  expect(toast.add).toHaveBeenCalledExactlyOnceWith({
    title: 'Could not create stone',
    description: 'Disk full',
    color: 'error'
  })
  expect(created).not.toHaveBeenCalled()
  dialog.show({ path: 'stone' })
  flush()
  expect(dialog.error()).toBeNull()
})

it('reports nothing for a project that is gone', async () => {
  const { dialog, code, created, toast, leaveProject } = fixture()
  code.resolve('code')
  dialog.show({ path: 'stone' })
  const show = vi.fn()
  await dialog.submit(async () => {
    leaveProject()
    return show
  })
  flush()
  expect(created).not.toHaveBeenCalled()
  expect(show).not.toHaveBeenCalled()
  expect(toast.add).not.toHaveBeenCalled()
  expect(dialog.busy()).toBe(false)
})

it.each(['load', 'create'])('keeps the next request while waiting for %s', async phase => {
  const { dialog, code, created } = fixture()
  const written = Promise.withResolvers<() => unknown>()
  const create = vi.fn(() => written.promise)
  if (phase === 'create') code.resolve('code')
  dialog.show({ path: 'stone' })
  const pending = dialog.submit(create)
  if (phase === 'create') await vi.waitFor(() => expect(create).toHaveBeenCalled())
  dialog.close()
  dialog.show({ path: 'water' })
  code.resolve('code')
  written.resolve(() => {})
  await pending
  flush()
  expect(create).toHaveBeenCalledTimes(phase === 'load' ? 0 : 1)
  // The Explorer refreshes for written files even if the dialog has been opened for something else.
  expect(created).toHaveBeenCalledTimes(phase === 'load' ? 0 : 1)
  expect(dialog.isOpen()).toBe(true)
  expect(dialog.request()).toEqual({ path: 'water' })
})

it('closes when the user opens another project', async () => {
  const { dialog, code, leaveProject } = fixture()
  code.resolve('code')
  const shows = dialog.show({ path: 'stone' })
  expect(shows?.()).toBe(true)
  leaveProject()
  flush()
  expect(dialog.isOpen()).toBe(false)
  expect(shows?.()).toBe(false)
  const create = vi.fn(async () => () => {})
  await dialog.submit(create)
  expect(create).not.toHaveBeenCalled()
  dialog.show({ path: 'water' })
  flush()
  expect(dialog.isOpen()).toBe(true)
})

it('stays closed when the user returns to its project', () => {
  const { dialog, leaveProject, returnToProject } = fixture()
  dialog.show({ path: 'stone' })
  flush()
  leaveProject()
  flush()
  returnToProject()
  flush()
  expect(dialog.isOpen()).toBe(false)
})

it('creates nothing if the user opens another project while the code loads', async () => {
  const { dialog, code, toast, leaveProject } = fixture()
  const create = vi.fn(async () => () => {})
  dialog.show({ path: 'stone' })
  const pending = dialog.submit(create)
  leaveProject()
  code.resolve('code')
  await pending
  flush()
  expect(create).not.toHaveBeenCalled()
  expect(toast.add).not.toHaveBeenCalled()
  expect(dialog.busy()).toBe(false)
})
