import { editorServices } from '../../test/editorServices'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'

import { expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createWorkspaceDocuments } from '../../test/workspace'
import { createProjectLifetime } from '~/project/projectOperation'
import { writeEntries } from '~/files/projectFiles'
import { createProjectLintPlanApplier } from './projectLintOperations'

function setup() {
  const documents = createWorkspaceDocuments()
  const files = new Map<string, string>()
  const fs = {
    exists: vi.fn(async (path: string) => files.has(path)),
    writeText: vi.fn(async (path: string, source: string) => {
      files.set(path, source)
    }),
    createFile: vi.fn(async (path: string, source: string) => {
      if (files.has(path)) throw new Error(`Cannot write to an existing destination: ${path}`)
      files.set(path, source)
    }),
    readText: vi.fn(async (path: string) => files.get(path) ?? '')
  }
  documents.resources.bindServices(editorServices({ readExternalText: fs.readText }))
  const workspace = createTestProjectWorkspace({ id: 'first', fs } as unknown as OpenedProject)
  const lifetime = createProjectLifetime(workspace, documents)
  const created = vi.fn(async (_path: string) => {})
  const apply = createProjectLintPlanApplier({
    lifetime,
    documents,
    create: path =>
      writeEntries(
        lifetime.capture()!,
        documents,
        { kind: 'create', path, content: '', mode: 'ensure' },
        () => created(path)
      )
  })
  return {
    project: workspace.projectNow,
    setProject: workspace.select,
    documents,
    files,
    fs,
    created,
    apply
  }
}

it('does not create missing fix targets after a project switch during preflight', async () => {
  const { project, setProject, fs, created, apply, documents } = setup()
  let finish!: (exists: boolean) => void
  fs.exists.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const plan = vi.fn(() => [])
  const applying = apply(['.gitignore'], plan)
  await vi.waitFor(() => expect(fs.exists).toHaveBeenCalledOnce())
  setProject(() => ({ ...project(), id: 'next' }))
  finish(false)
  await expect(applying).rejects.toThrow('Project operation is stale')
  expect(fs.createFile).not.toHaveBeenCalled()
  expect(created).not.toHaveBeenCalled()
  expect(plan).not.toHaveBeenCalled()
  expect(documents.resources.documents()).toEqual([])
  await documents.disposeActivation()
})

it('does not publish or apply a fix after an accepted target write completes in an old project', async () => {
  const { project, setProject, fs, created, apply, documents } = setup()
  let finish!: () => void
  fs.createFile.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const plan = vi.fn(() => [])
  const applying = apply(['.gitignore'], plan)
  await vi.waitFor(() => expect(fs.createFile).toHaveBeenCalledOnce())
  setProject(() => ({ ...project(), id: 'next' }))
  finish()
  await expect(applying).rejects.toThrow('Project operation is stale')
  expect(created).not.toHaveBeenCalled()
  expect(plan).not.toHaveBeenCalled()
  expect(documents.resources.documents()).toEqual([])
  await documents.disposeActivation()
})

it('creates a missing target and stages its fix as one dirty undoable edit in the captured controller', async () => {
  const { fs, files, created, apply, documents } = setup()
  expect(
    await apply(['.gitignore'], ([document]) => [
      { ...document!, after: 'target\n', replacements: 1, before: document!.source }
    ])
  ).toBe(1)
  expect(fs.createFile).toHaveBeenCalledExactlyOnceWith('.gitignore', '')
  expect(files.get('.gitignore')).toBe('')
  expect(created).toHaveBeenCalledExactlyOnceWith('.gitignore')
  const resource = documents.getResource('.gitignore')!
  expect(resource.source.value).toBe('target\n')
  expect(resource.dirty.value).toBe(true)
  await documents.controller.undo()
  expect(resource.source.value).toBe('')
  expect(resource.dirty.value).toBe(false)
  await documents.disposeActivation()
})

it('preserves a file created while another lint target is being checked', async () => {
  const { fs, files, apply, documents } = setup()
  const path = '.gitignore'
  files.set('BP/notes.txt', 'unchanged')
  let finish!: (exists: boolean) => void
  fs.exists.mockResolvedValueOnce(false).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  try {
    const applying = apply([path, 'BP/notes.txt'], () => []).catch(() => 0)
    await vi.waitFor(() => expect(fs.exists).toHaveBeenCalledTimes(2))
    files.set(path, 'KEEP')
    finish(true)
    await applying
    expect(files.get(path)).toBe('KEEP')
  } finally {
    await documents.disposeActivation()
  }
})
