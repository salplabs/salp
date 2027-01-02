import { afterEach, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createWorkspaceDocuments } from '../../test/workspace'
import { captureProjectOperation, StaleProjectOperation } from './projectOperation'

const workspaces: ReturnType<typeof createWorkspaceDocuments>[] = []
afterEach(async () => {
  await Promise.all(workspaces.splice(0).map(documents => documents.dispose()))
})

function fixture() {
  const documents = createWorkspaceDocuments()
  workspaces.push(documents)
  const opened = {
    id: 'project',
    fs: { readText: vi.fn(async () => 'disk') }
  } as unknown as OpenedProject
  documents.startProject(opened)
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

it('ends an operation with its project, also when the same project opens again', async () => {
  const f = fixture()
  const operation = f.capture()!
  const closing = f.documents.dispose()
  expect(operation.isCurrent()).toBe(false)
  expect(operation.signal.aborted).toBe(true)
  await closing
  const again = { ...f.opened }
  f.documents.startProject(again)
  f.select(again)
  expect(operation.isCurrent()).toBe(false)
  expect(operation.sources.active).toBe(false)
  expect(f.capture()!.isCurrent()).toBe(true)
})

it('ends an operation when no project is selected, before the documents have closed', () => {
  const f = fixture()
  const operation = f.capture()!
  f.select(null)
  expect(operation.isCurrent()).toBe(false)
  expect(operation.sources.active).toBe(true)
  expect(f.capture()).toBeNull()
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
  f.documents.startProject(null)
  finish('old disk')
  await result
  expect(operation.isCurrent()).toBe(false)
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
  f.documents.startProject(null)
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
