import { afterEach, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { captureProjectOperation, StaleProjectOperation } from './projectOperation'

const workspaces: ReturnType<typeof createIdeDocuments>[] = []
afterEach(async () => {
  await Promise.all(workspaces.splice(0).map(documents => documents.dispose()))
})

function fixture() {
  const documents = createIdeDocuments()
  workspaces.push(documents)
  const opened = {
    id: 'project',
    fs: { readText: vi.fn(async () => 'disk') }
  } as unknown as OpenedProject
  documents.controller.bindAuthoredProject(opened)
  let current: OpenedProject | null = opened
  const capture = () => captureProjectOperation(() => current, documents)
  return {
    documents,
    opened,
    capture,
    select(project: OpenedProject | null) {
      current = project
    }
  }
}

it('distinguishes authored ownership from the session port across a mode reopen', () => {
  const f = fixture()
  const operation = f.capture()!
  f.select(null)
  expect(operation.isCurrent()).toBe(false)
  expect(operation.isAuthoredCurrent()).toBe(false)
  expect(operation.sources.active).toBe(true)
  f.select({ ...f.opened, buildMode: 'production' })
  expect(operation.isCurrent()).toBe(false)
  expect(operation.isAuthoredCurrent()).toBe(true)
  expect(f.capture()!.isCurrent()).toBe(true)
})

it('rejects a same-ID foreign filesystem until the canonical workspace retires', async () => {
  const f = fixture()
  const operation = f.capture()!
  const foreign = { ...f.opened, fs: { ...f.opened.fs } }
  f.select(foreign)
  expect(operation.isAuthoredCurrent()).toBe(false)
  expect(f.capture()).toBeNull()
  await f.documents.dispose()
  expect(f.capture()!.isCurrent()).toBe(true)
  expect(operation.sources.active).toBe(false)
})

it('rejects a disk-read completion after reset even when the project object is unchanged', async () => {
  const f = fixture()
  let finish!: (source: string) => void
  vi.mocked(f.opened.fs.readText).mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const operation = f.capture()!
  const reading = operation.readText('file.json')
  const result = expect(reading).rejects.toBeInstanceOf(StaleProjectOperation)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  f.documents.controller.reset()
  finish('old disk')
  await result
  expect(operation.isAuthoredCurrent()).toBe(false)
})

it('preserves actual completion and failure of filesystem writes admitted before retirement', async () => {
  const f = fixture()
  let finish!: () => void
  const writing = vi.fn(
    () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  )
  f.opened.fs.writeText = writing
  const operation = f.capture()!
  const accepted = operation.fs.writeText('saved.json', 'accepted source')
  f.documents.controller.reset()
  finish()
  await expect(accepted).resolves.toBeUndefined()
  expect(writing).toHaveBeenCalledExactlyOnceWith('saved.json', 'accepted source')
  await expect(operation.fs.writeText('other.json', 'not admitted')).rejects.toBeInstanceOf(
    StaleProjectOperation
  )
  expect(writing).toHaveBeenCalledOnce()
})

it.each(['cancel', 'dispose'] as const)(
  'preserves project error type, message and retirement reason on %s',
  async action => {
    const f = fixture()
    vi.mocked(f.opened.fs.readText).mockImplementationOnce(() => new Promise<string>(() => {}))
    const operation = f.capture()!
    const reading = operation.fs.readText('pending.json')
    const rejected = expect(reading).rejects.toMatchObject({
      name: 'StaleProjectOperation',
      message: 'Project operation is stale.',
      retirement: action === 'cancel' ? 'cancelled' : 'disposed'
    })
    operation[action]()
    await rejected
    await expect(reading).rejects.toBeInstanceOf(StaleProjectOperation)
    expect(operation.signal.reason).toBeInstanceOf(StaleProjectOperation)
    expect(operation.signal.reason.retirement).toBe(operation.retirement)
    expect(f.capture()!.isCurrent()).toBe(true)
  }
)
