import { configuredWorldDirectories } from '@salpland/ide-runtime/browser/shell'
import { IdeLspWorkspace } from '~/workbench/lsp/ideLspWorkspace'
import { createSignal } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'

import type { OpenedProject } from '@salpland/ide-runtime/protocol'
import { createIdeDocuments } from './useIdeDocuments'
import { createProjectLanguageOperations } from './projectLanguageOperations'

vi.mock('@salpland/ide-runtime/browser/shell', () => ({
  configuredWorldDirectories: vi.fn(async () => ['worlds'])
}))

function harness() {
  const first: OpenedProject = {
    id: 'same-id',
    fs: {
      readText: vi.fn(async () => 'disk'),
      exists: vi.fn(async () => false),
      writeText: vi.fn(async () => {}),
      createFile: vi.fn(async (path: string) => {
        if (await first.fs.exists(path)) throw new Error('A file with this name already exists')
      })
    },
    session: { applyChanges: vi.fn(async () => ({ revision: 5 })) }
  } as unknown as OpenedProject
  const project = createSignal<OpenedProject | null>(first)
  const documents = createIdeDocuments()
  const showEditor = vi.fn()
  const notify = vi.fn(async () => {})
  const callbacks = createProjectLanguageOperations({
    project: project[0],
    documents,
    showEditor,
    captureFileChangeNotifications: () => notify,
    rename: vi.fn(async () => {})
  })
  const owner = { project: first, isCurrent: () => project[0]() === first }
  return { first, project, documents, callbacks, owner, showEditor, notify }
}

it('does not open a navigation result into a replacement project with the same id', async () => {
  const f = harness()
  let finish!: (text: string) => void
  vi.mocked(f.first.fs.readText).mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const pending = f.callbacks.displayFile('BP/a.json', undefined, f.owner)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  f.project[1](() => ({ ...f.first }))
  finish('{"old":true}')
  await pending
  expect(f.documents.getByPath('BP/a.json')).toBeUndefined()
  expect(f.showEditor).not.toHaveBeenCalled()
})

it('revokes pending navigation when only the document controller is replaced', async () => {
  const f = harness()
  let finish!: (text: string) => void
  vi.mocked(f.first.fs.readText).mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const pending = f.callbacks.displayFile('BP/a.json', undefined, f.owner)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  await f.documents.dispose()
  finish('{}')
  await pending
  expect(f.documents.getByPath('BP/a.json')).toBeUndefined()
  expect(f.showEditor).not.toHaveBeenCalled()
})

it('prefers canonical edits arriving during navigation IO', async () => {
  const f = harness()
  let finish!: (text: string) => void
  vi.mocked(f.first.fs.readText).mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const pending = f.callbacks.displayFile('BP/a.json', undefined, f.owner)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  f.documents.openInBackground({ path: 'BP/a.json', content: '{"live":true}', dirty: true })
  finish('{"old":true}')
  await pending
  expect(await f.documents.readResourceSource('BP/a.json')).toBe('{"live":true}')
  expect(f.documents.getResource('BP/a.json')?.dirty.value).toBe(true)
  expect(f.showEditor).toHaveBeenCalledOnce()
})

it('does not report a completed overwrite as failed when world settings are unreadable', async () => {
  const f = harness()
  vi.mocked(configuredWorldDirectories).mockRejectedValueOnce(new Error('Access denied'))
  const path = 'BP/functions/db/a.mcfunction'
  const result = await f.callbacks.createFile!(path, { overwrite: true }, f.owner)
  expect(f.first.fs.writeText).toHaveBeenCalledWith(path, '')
  expect(result).toBe(true)
})

it('reports a completed overwrite even if the build session rejects the update', async () => {
  const f = harness()
  vi.mocked(f.first.session.applyChanges).mockRejectedValue(new Error('session stopped'))
  const path = 'BP/functions/db/a.mcfunction'
  const result = await f.callbacks.createFile!(path, { overwrite: true }, f.owner)
  expect(f.first.fs.writeText).toHaveBeenCalledWith(path, '')
  expect(result).toBe(true)
})

it('leaves a file alone that appears while a server creates it', async () => {
  const f = harness()
  const path = 'BP/functions/db/a.mcfunction'
  const files = new Map<string, string>()
  const appear = () => void files.set(path, 'say outside')
  vi.mocked(f.first.fs.exists).mockImplementation(async file => {
    const found = files.has(file)
    appear()
    return found
  })
  vi.mocked(f.first.fs.writeText).mockImplementation(
    async (file, text) => void files.set(file, text)
  )
  vi.mocked(f.first.fs.createFile).mockImplementation(async () => {
    appear()
    throw new Error('A file with this name already exists')
  })
  expect(await f.callbacks.createFile!(path, undefined, f.owner)).toBe(false)
  files.clear()
  expect(await f.callbacks.createFile!(path, { ignoreIfExists: true }, f.owner)).toBe('ignored')
  expect(files.get(path)).toBe('say outside')
  expect(f.first.session.applyChanges).not.toHaveBeenCalled()
})

it('does not publish a create response through replacement language or document ports', async () => {
  const f = harness()
  let complete!: () => void
  vi.mocked(f.first.session.applyChanges).mockImplementation(
    () =>
      new Promise(resolve => {
        complete = () => resolve({ revision: 5 } as never)
      })
  )
  const pending = f.callbacks.createFile!('BP/new.json', undefined, f.owner)
  await vi.waitFor(() => expect(complete).toBeTypeOf('function'))
  f.project[1](() => ({ ...f.first }))
  complete()
  expect(await pending).toBe(false)
  expect(f.notify).not.toHaveBeenCalled()
})

it.each([
  ['the text it edited', 'one\r\n', false],
  ['newer text', 'outside\r\n', true]
])('opens a closed file on %s when a server edit changes it', async (_name, disk, conflict) => {
  const f = harness()
  vi.mocked(f.first.fs.readText).mockResolvedValue(disk)
  f.callbacks.applyFileUpdate('BP/a.json', 'two\n', 'one\n', f.owner)
  await vi.waitFor(() =>
    expect(f.documents.getResource('BP/a.json')?.snapshot().source).toBe('two\n')
  )
  const resource = f.documents.getResource('BP/a.json')!
  expect(resource.dirty.value).toBe(true)
  expect(f.documents.tabs().map(tab => 'path' in tab && tab.path)).toContain('BP/a.json')
  // Saving compares the file on disk with this baseline.
  expect(resource.diskBaseline() === disk).toBe(!conflict)
})

it('opens the actual contents after ignoring creation of an existing file', async () => {
  const f = harness()
  vi.mocked(f.first.fs.exists).mockResolvedValue(true)
  const workspace = new IdeLspWorkspace({ didOpen: vi.fn() } as never, {
    toFileUri: path => path,
    toProjectPath: uri => uri,
    createFile: (path, options) => f.callbacks.createFile!(path, options, f.owner),
    loadFile: path => f.callbacks.loadFile!(path, f.owner)
  })
  expect(await workspace.createFile('BP/a.json', { ignoreIfExists: true })).toBe(true)
  expect(f.first.fs.writeText).not.toHaveBeenCalled()
  expect((await workspace.requestFile('BP/a.json'))?.doc.toString()).toBe('disk')
})
