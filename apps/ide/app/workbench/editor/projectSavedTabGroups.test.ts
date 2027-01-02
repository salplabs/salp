import { afterEach, expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createWorkspaceDocuments } from '../../../test/workspace'
import { captureProjectOperation } from '~/project/projectOperation'
import { projectSavedTabGroupIo } from './projectSavedTabGroups'
import { SAVED_TAB_GROUPS_FILE } from '~/workbench/tabs/savedTabGroups'

const workspaces: ReturnType<typeof createWorkspaceDocuments>[] = []
afterEach(async () => {
  await Promise.all(workspaces.splice(0).map(documents => documents.dispose()))
  vi.restoreAllMocks()
})

it.each([false, true])(
  'keeps an admitted saved-group write pending through retirement and preserves its result (failure: %s)',
  async fails => {
    const documents = createWorkspaceDocuments()
    workspaces.push(documents)
    let resolve!: () => void, reject!: (error: Error) => void
    const writeText = vi.fn(
      () =>
        new Promise<void>((done, fail) => {
          resolve = done
          reject = fail
        })
    )
    const opened = {
      id: 'project',
      fs: { exists: vi.fn(async () => true), writeText }
    } as unknown as OpenedProject
    const operation = captureProjectOperation(() => opened, documents)!
    const refresh = vi.fn(async () => {})
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    const io = projectSavedTabGroupIo(operation, refresh)
    let settled = false
    const failure = new Error('Metadata write failed')
    const writing = io.write('saved groups')
    void writing.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    const result = fails
      ? expect(writing).rejects.toBe(failure)
      : expect(writing).resolves.toBeUndefined()
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    const queued = expect(io.write('not admitted')).rejects.toThrow('stale')
    documents.startProject(null)
    await Promise.resolve()
    expect(settled).toBe(false)
    if (fails) reject(failure)
    else resolve()
    await Promise.all([result, queued])
    expect(writeText).toHaveBeenCalledExactlyOnceWith(SAVED_TAB_GROUPS_FILE, 'saved groups')
    expect(refresh).not.toHaveBeenCalled()
    if (fails)
      expect(report).toHaveBeenCalledExactlyOnceWith(
        '[salp] Retired saved-group write failed',
        failure
      )
    else expect(report).not.toHaveBeenCalled()
  }
)

it('rejects saved-group preflight retirement before creating directories or writing metadata', async () => {
  const documents = createWorkspaceDocuments()
  workspaces.push(documents)
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  const exists = vi.fn(() => new Promise<boolean>(() => {}))
  const createDirectory = vi.fn(),
    writeText = vi.fn()
  const opened = {
    id: 'project',
    fs: { exists, createDirectory, writeText }
  } as unknown as OpenedProject
  const operation = captureProjectOperation(() => opened, documents)!
  const writing = projectSavedTabGroupIo(operation, vi.fn()).write('{}')
  const result = expect(writing).rejects.toThrow('stale')
  await vi.waitFor(() => expect(exists).toHaveBeenCalledOnce())
  documents.startProject(null)
  await result
  expect(createDirectory).not.toHaveBeenCalled()
  expect(writeText).not.toHaveBeenCalled()
  expect(report).not.toHaveBeenCalled()
})
