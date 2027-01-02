import { editorServices } from '../../test/editorServices'
import { savesText } from '../../test/savedFiles'
import { configuredWorldDirectories } from '@salplabs/ide-runtime/browser/shell'
import { EditorModel, Text } from '@salplabs/pegea'
import { expect, it, vi } from 'vitest'

import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { TextEdit } from 'vscode-languageserver-protocol'
import type { WorkspaceFiles } from './client/workspaceEdits'
import { closeEditors, connectProject, uriOf } from '../../test/codeEditor'
import { createDocumentServices } from '../../test/documentServices'
import { trackLifetimes } from '../../test/lifetimes'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createProjectLifetime } from '~/project/projectOperation'
import { createWorkspaceDocuments } from '../../test/workspace'
import { createProjectLanguageOperations } from './projectLanguageOperations'

vi.mock('@salplabs/ide-runtime/browser/shell', () => ({
  configuredWorldDirectories: vi.fn(async () => ['worlds'])
}))

function harness() {
  const first: OpenedProject = {
    id: 'same-id',
    fs: {
      readText: vi.fn(async () => 'disk'),
      exists: vi.fn(async () => false),
      remove: vi.fn(async () => {}),
      writeText: vi.fn(async () => {}),
      createFile: vi.fn(async (path: string) => {
        if (await first.fs.exists(path)) throw new Error('A file with this name already exists')
      })
    },
    session: { applyChanges: vi.fn(async () => ({ revision: 5 })) }
  } as unknown as OpenedProject
  const workspace = createTestProjectWorkspace<OpenedProject | null>(first)
  const documents = createWorkspaceDocuments()
  const notify = vi.fn(async () => {})
  const callbacks = createProjectLanguageOperations({
    lifetime: createProjectLifetime(workspace, documents),
    documents,
    captureFileChangeNotifications: () => notify,
    dropFile: vi.fn(),
    fileListChanged: vi.fn(),
    toast: { add: vi.fn() },
    rename: vi.fn(async () => {})
  })
  const owner = { project: first, isCurrent: () => workspace.projectNow() === first }
  return { first, setProject: workspace.select, documents, callbacks, owner, notify }
}

/** Reads a file for an edit, which takes until the returned function is called. */
function openSlowly(f: ReturnType<typeof harness>) {
  const read = Promise.withResolvers<string>()
  vi.mocked(f.first.fs.readText).mockReturnValue(read.promise)
  const pending = f.callbacks.openDocument('BP/a.json', '{"old":true}', f.owner)
  return { pending, finish: read.resolve }
}

/** Two files right after a rename that changed both, and nothing is saved yet. */
async function renamed() {
  const { documents, callbacks, owner } = harness()
  const { client, project } = await connectProject()
  const saveText = vi.fn(async (_path: string, _source: string) => true)
  try {
    const host = documents.tabHost
    documents.resources.bindServices(editorServices({ saveText: savesText(saveText) }))
    const paths = ['en_US.lang', 'de_DE.lang'] as const
    for (const path of paths) {
      const { tab } = documents.open({ path, content: 'old=value\r\n', preview: false })
      host.acquire(tab)
      client.hold(uriOf(path), 'lang', callbacks.documentOf(path)!)
    }
    Object.assign(project, {
      documentOf: callbacks.documentOf,
      workspaceDocuments: callbacks.workspaceDocuments,
      applyTextEdits: edits => callbacks.applyTextEdits!(edits, owner)
    } satisfies Partial<WorkspaceFiles>)
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }
    const changes = Object.fromEntries(
      paths.map(path => [uriOf(path), [{ range, newText: 'new' }]])
    )
    const sources = () => paths.map(path => documents.getResource(path)!.snapshot().source)
    expect(await client.edits.apply({ changes }, client.edits.texts())).toBe(true)
    expect(sources()).toEqual(['new=value\r\n', 'new=value\r\n'])
    return { documents, callbacks, host, client, paths, sources, changes, saveText, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
  async function dispose() {
    closeEditors()
    await documents.dispose()
  }
}

/** Both files are saved, and the second one is closed. */
async function afterRename() {
  const f = await renamed()
  const { documents, host, client, paths } = f
  await documents.saveAll()
  const second = documents.groupStore.findTabByPath(paths[1])!.tab
  documents.closeTab(second.id)
  await host.close(second.id)
  client.dropFile(uriOf(paths[1]))
  return f
}

const newLifetime = trackLifetimes()

it('undoes a rename in one file after the other was closed without saving', async () => {
  const { documents, callbacks, host, paths, dispose } = await renamed()
  try {
    const { tab } = documents.groupStore.findTabByPath(paths[1])!
    documents.resources.bindServices(
      editorServices({ readExternalText: async () => 'old=value\r\n' })
    )
    expect(await host.unsavedWork.discardTabs([tab.id])).toBe(true)
    documents.closeTab(tab.id)
    await host.close(tab.id)
    expect(documents.controller.ownsHistory('undo', paths[0])).toBe(true)
    const view = new EditorModel(callbacks.documentOf(paths[0])!)
    expect(view.undo()).toBe(true)
    expect(view.text.toString()).toBe('old=value\n')
    expect(view.redo()).toBe(true)
    expect(view.text.toString()).toBe('new=value\n')
  } finally {
    await dispose()
  }
})

it('renames again after closing a shared target', async () => {
  const { client, changes, sources, dispose } = await afterRename()
  try {
    for (const [edit] of Object.values(changes)) edit!.newText = 'two'
    expect(await client.edits.apply({ changes }, client.edits.texts())).toBe(true)
    expect(sources()).toEqual(['two=value\r\n', 'two=value\r\n'])
  } finally {
    await dispose()
  }
})

it('undoes and saves at the new path after moving a closed target', async () => {
  const { documents, paths, saveText, dispose } = await afterRename()
  try {
    const moved = 'fr_FR.lang'
    documents.remapPath(paths[1], moved)
    await documents.controller.undo()
    await documents.saveAll()
    expect(documents.getResource(paths[1])).toBeUndefined()
    expect(saveText).toHaveBeenCalledWith(moved, 'old=value\r\n')
  } finally {
    await dispose()
  }
})

async function branchAfterUndo({ documents, paths }: Awaited<ReturnType<typeof afterRename>>) {
  await documents.controller.undo()
  const file = documents.getResource(paths[0])!.document
  file.edit({ changes: [{ from: 0, to: 0, insert: Text.of('x') }] })
  await documents.controller.flush()
}

it('saves a closed file after typing in its peer drops their shared redo step', async () => {
  const f = await afterRename()
  const { documents, paths, saveText } = f
  try {
    await branchAfterUndo(f)
    await documents.saveAll()
    expect(saveText).toHaveBeenCalledWith(paths[1], 'old=value\r\n')
    expect(documents.getResource(paths[1])).toBeUndefined()
    expect(documents.unsavedWork.filesNow('everything')).toEqual([])
  } finally {
    await f.dispose()
  }
})

it('asks before quitting with a closed draft, then releases it on project switch', async () => {
  const f = await afterRename()
  const { documents, paths, host } = f
  try {
    const peer = documents.getResource(paths[1])!
    const dispose = vi.spyOn(peer, 'dispose')
    await branchAfterUndo(f)
    const tab = documents.groupStore.findTabByPath(paths[0])!.tab
    await host.save(tab.id)
    const workspace = createTestProjectWorkspace(null)
    const { closing } = newLifetime().run(() =>
      createDocumentServices({
        lifetime: createProjectLifetime(workspace, documents),
        documents,
        editor: () => null
      })
    )
    const quitting = closing.confirmLeave('Quit Salp IDE', 'Save?', async () => true)
    expect(closing.questionNow()?.title).toBe('Quit Salp IDE')
    void closing.answer('cancel')
    expect(await quitting).toBe(false)
    expect(dispose).not.toHaveBeenCalled()
    await documents.disposeActivation()
    expect(dispose).toHaveBeenCalledOnce()
    expect(documents.resources.list()).toEqual([])
    expect(documents.unsavedWork.filesNow('everything')).toEqual([])
  } finally {
    await f.dispose()
  }
})

it('frees a reopened draft when its last tab closes with Don’t save', async () => {
  const f = await afterRename()
  const { documents, paths, host } = f
  try {
    documents.resources.bindServices(
      editorServices({ readExternalText: async () => 'new=value\r\n' })
    )
    await branchAfterUndo(f)
    const { tab } = documents.open({ path: paths[1], content: 'new=value\r\n', preview: false })
    host.acquire(tab)
    expect(host.unsavedWork.lostPathsNow([tab.id])).toEqual([paths[1]])
    expect(await host.unsavedWork.discardTabs([tab.id])).toBe(true)
    documents.closeTab(tab.id)
    await host.close(tab.id)
    expect(documents.getResource(paths[1])).toBeUndefined()
  } finally {
    await f.dispose()
  }
})

it('undoes and redoes a language server rename in all its files together', async () => {
  const { documents, callbacks, host, paths, sources, dispose } = await afterRename()
  try {
    expect(documents.controller.ownsHistory('undo', paths[0])).toBe(true)
    await documents.controller.undo()
    expect(sources()).toEqual(['old=value\r\n', 'old=value\r\n'])
    const reopened = documents.open({ path: paths[1], content: 'new=value\r\n', preview: false })
    host.acquire(reopened.tab)
    expect(callbacks.documentOf(paths[1])!.canEdit()).toBe(true)
    await documents.controller.redo()
    expect(sources()).toEqual(['new=value\r\n', 'new=value\r\n'])
    for (const { id } of documents.groupStore.listTabs()) {
      documents.closeTab(id)
      await host.close(id)
    }
    expect(documents.resources.list()).toEqual([])
  } finally {
    await dispose()
  }
})

it.each([true, false])(
  'updates imports after moving a script (also imported: %s)',
  async imported => {
    const { documents, callbacks, owner } = harness()
    const { client, project, server } = await connectProject()
    const from = 'BP/scripts/lib/grow.ts'
    const to = 'BP/scripts/grow.ts'
    const main = 'BP/scripts/main.ts'
    try {
      Object.assign(project, {
        documentOf: callbacks.documentOf,
        applyTextEdits: edits => callbacks.applyTextEdits!(edits, owner)
      } satisfies Partial<WorkspaceFiles>)
      const changes: Record<string, TextEdit[]> = {}
      function addImport(path: string, name: string, newText: string) {
        documents.open({ path, content: `import "${name}"`, preview: false })
        client.hold(uriOf(path), 'typescript', callbacks.documentOf(path)!)
        const range = {
          start: { line: 0, character: 8 },
          end: { line: 0, character: 8 + name.length }
        }
        changes[uriOf(path)] = [{ range, newText }]
      }
      addImport(from, './size.js', './lib/size.js')
      if (imported) addImport(main, './lib/grow.js', './grow.js')
      const update = client.edits.updateFileReferences(uriOf(from), uriOf(to))
      server.answer('workspace/willRenameFiles', { changes })
      const apply = await update
      documents.remapPath(from, to)
      client.dropFile(uriOf(from))
      documents.open({ path: from, content: 'replacement', preview: false })
      expect(await apply()).toBe(true)
      const source = (path: string) => documents.getResource(path)!.snapshot().source
      expect(source(from)).toBe('replacement')
      expect(source(to)).toBe('import "./lib/size.js"')
      if (imported) expect(source(main)).toBe('import "./grow.js"')
    } finally {
      closeEditors()
      await documents.dispose()
    }
  }
)

it('does not open a file for an edit in a replacement project with the same id', async () => {
  const f = harness()
  const { pending, finish } = openSlowly(f)
  f.setProject(() => ({ ...f.first }))
  finish('{"old":true}')
  expect(await pending).toBeNull()
  expect(f.documents.getResource('BP/a.json')).toBeUndefined()
})

it('does not open a file for an edit once the documents are gone', async () => {
  const f = harness()
  const { pending, finish } = openSlowly(f)
  await f.documents.dispose()
  finish('{}')
  expect(await pending).toBeNull()
  expect(f.documents.getResource('BP/a.json')).toBeUndefined()
})

it('hands an edit the document that was opened while the file was read', async () => {
  const f = harness()
  const { pending, finish } = openSlowly(f)
  f.documents.openInBackground({ path: 'BP/a.json', content: '{"live":true}', dirty: true })
  finish('{"old":true}')
  expect((await pending)?.text.toString()).toBe('{"live":true}')
  expect(f.documents.getResource('BP/a.json')?.dirty.value).toBe(true)
})

it('keeps unsaved text when a language command requests an overwrite or deletion', async () => {
  const f = harness()
  const path = 'BP/a.json'
  f.documents.open({ path, content: '{}' })
  const file = f.documents.getResource(path)!
  await file.commit('{"mine":true}')
  expect(await f.callbacks.createFile!(path, { overwrite: true }, f.owner)).toBe(false)
  expect(await f.callbacks.deleteFile!(path, undefined, f.owner)).toBe(false)
  expect(f.first.fs.remove).not.toHaveBeenCalled()
  expect(f.first.fs.writeText).not.toHaveBeenCalled()
  expect(file.snapshot()).toMatchObject({ source: '{"mine":true}', dirty: true })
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
  f.setProject(() => ({ ...f.first }))
  complete()
  expect(await pending).toBe(false)
  expect(f.notify).not.toHaveBeenCalled()
})

it('refuses a disk replacement while opening a closed rename target', async () => {
  const f = harness()
  try {
    const { pending, finish } = openSlowly(f)
    finish('{"outside":true}')
    expect(await pending).toBeNull()
    expect(f.documents.getResource('BP/a.json')).toBeUndefined()
  } finally {
    await f.documents.dispose()
  }
})

it('preserves line endings when opening a closed file for a server edit', async () => {
  const f = harness()
  const disk = 'one\r\n'
  try {
    vi.mocked(f.first.fs.readText).mockResolvedValue(disk)
    const document = await f.callbacks.openDocument('BP/a.json', 'one\n', f.owner)
    expect(document!.text.toString()).toBe('one\n')
    document!.edit({ changes: [{ from: 0, to: 3, insert: Text.of('two') }] })
    const resource = f.documents.getResource('BP/a.json')!
    await vi.waitFor(() => expect(resource.dirty.value).toBe(true))
    expect(f.documents.tabs().map(tab => 'path' in tab && tab.path)).toContain('BP/a.json')
    expect(resource.diskBaseline()).toBe(disk)
  } finally {
    await f.documents.dispose()
  }
})

it('releases clean peek resources and retains a dirty one with its history before release', async () => {
  const { callbacks, owner, documents } = harness()
  const path = 'BP/a.json'
  try {
    expect(callbacks.acquirePeek!(path, undefined, owner)).toBeNull()
    const clean = callbacks.acquirePeek!(path, '{}', owner)!
    const shared = callbacks.acquirePeek!(path, undefined, owner)!
    expect(shared.document).toBe(clean.document)
    shared.release()
    expect(documents.groupStore.listTabs()).toHaveLength(0)
    clean.release()
    expect(documents.getResource(path)).toBeUndefined()
    const changed = callbacks.acquirePeek!(path, '{}', owner)!
    changed.document.edit({ changes: [{ from: 1, to: 1, insert: Text.of('"x":1') }] })
    changed.retainUnsaved()
    changed.release()
    expect(documents.getResource(path)?.document).toBe(changed.document)
    expect(documents.getResource(path)?.history.canUndo).toBe(true)
    expect(documents.groupStore.listTabs()).toMatchObject([{ path, preview: false }])
  } finally {
    await documents.dispose()
  }
})
