import { EditorModel, Text } from '@salplabs/pegea'
import { closeEditors, connectProject, uriOf } from '../../test/codeEditor'
import { createProjectLanguageOperations } from '~/language/projectLanguageOperations'
import type { WorkspaceFiles } from '~/language/client/workspaceEdits'
import { editorServices } from '../../test/editorServices'
import type { DraftSource, OpenedProject, ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { trackLifetimes } from '../../test/lifetimes'
import { listFiles } from '../../test/listFiles'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createDocumentServices } from '../../test/documentServices'
import type { WorkspaceDocuments } from './useWorkspaceDocuments'
import { createWorkspaceDocuments } from '../../test/workspace'
import { editProjectJson } from './projectFiles'
import { useFileMutations } from './useFileMutations'
import { createProjectLifetime } from '~/project/projectOperation'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { createProjectBinaryResource } from '~/workbench/resources/binaryResource'
import { createFileTab } from '~/workbench/tabs/editorTabs'

vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  parseJsonc: async (source: string) => JSON.parse(source)
}))
vi.mock('~/shell/notifications/useToast', () => ({ useToast: () => ({ add: vi.fn() }) }))
vi.mock('@salplabs/ide-runtime/browser/trash', () => ({
  async trashProjectPath(fs: ProjectFileSystem, path: string) {
    const text = await fs.readText(path).catch(() => null)
    await fs.remove(path)
    return { id: JSON.stringify([path, text]) }
  },
  restoreProjectTrash: (fs: ProjectFileSystem, id: string) =>
    fs.createFile(...(JSON.parse(id) as [string, string]))
}))

const newLifetime = trackLifetimes()
const opened: WorkspaceDocuments[] = []
afterEach(async () => {
  for (const documents of opened.splice(0)) await documents.dispose()
})

const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** A project in memory, with the services that save, move and delete its files. */
function fixture(saved: Record<string, string>) {
  const files = new Map(Object.entries(saved))
  const inside = (folder: string) =>
    [...files.keys()].filter(path => path === folder || path.startsWith(`${folder}/`))
  const fs = {
    list: async (folder: string) => listFiles(files.keys(), folder),
    async exists(path: string) {
      return inside(path).length > 0
    },
    async readText(path: string) {
      const text = files.get(path)
      if (text === undefined) throw Object.assign(new Error(path), { code: 'not-found' })
      return text
    },
    readBytes: async (path: string) => encode(await fs.readText(path)),
    createDirectory: async (_path: string) => {},
    createFile: async (path: string, text: string) => void files.set(path, text),
    writeText: vi.fn(async (path: string, text: string) => void files.set(path, text)),
    writeBytes: (path: string, bytes: Uint8Array) => fs.writeText(path, decode(bytes)),
    async rename(from: string, to: string) {
      for (const path of inside(from)) {
        files.set(to + path.slice(from.length), files.get(path)!)
        files.delete(path)
      }
    },
    async copy(from: string, to: string) {
      for (const path of inside(from)) files.set(to + path.slice(from.length), files.get(path)!)
    },
    async remove(folder: string) {
      for (const path of inside(folder)) files.delete(path)
    }
  }
  const applyChanges = vi.fn(async (_changes: readonly object[]) => ({ revision: 1 }))
  const project = createTestProjectWorkspace({
    id: 'project',
    fs,
    session: { applyChanges }
  } as unknown as OpenedProject)
  const lifetime = newLifetime()
  const documents = lifetime.run(createWorkspaceDocuments)
  opened.push(documents)
  const projectLifetime = createProjectLifetime(project, documents)
  const notify = vi.fn((_path: string, _source: string | null) => {})
  const publisher = {
    captureFileChangeNotifications: () => async (path: string, source: DraftSource | null) =>
      notify(path, source?.toString() ?? null),
    emitAssetChange: () => {},
    scheduleWatchBuild: () => {},
    fileListChanged: () => {}
  }
  const { overlays, saves } = lifetime.run(() =>
    createDocumentServices({
      ...publisher,
      lifetime: projectLifetime,
      documents,
      editor: () => null
    })
  )
  documents.resources.bindServices(
    editorServices({
      readText: fs.readText,
      readExternalText: fs.readText,
      readExternalBytes: path => fs.readBytes(path),
      ...saves,
      publishOverlay: (path, source, dirty) => overlays.publish({ path, source, dirty }),
      publishBinaryOverlay: (path, bytes, dirty) => overlays.publish({ path, bytes, dirty })
    })
  )
  const { applyExplorerMutation } = useFileMutations({
    lifetime: projectLifetime,
    documents,
    publisher,
    updateFileReferences: async () => async () => true,
    toast: { add: vi.fn() }
  })
  const unsavedNow = (path: string) =>
    new DiscardedEdits(documents.unsavedWork.filesNow({ paths: [path] }))
  async function edit(path: string, text: string) {
    documents.open({ path, content: files.get(path), preview: false })
    const resource = documents.getResource(path)!
    await resource.commit(text)
    return resource
  }
  /** A binary file, whose value is its text. */
  async function editBinary(path: string, text: string) {
    const { resource } = documents.resources.acquire(`binary:${path}`, () =>
      createProjectBinaryResource<string>({
        identity: `binary:${path}`,
        file: { path },
        decode,
        encode,
        clone: value => value,
        services: documents.resources.services
      })
    )
    await resource.load(encode(files.get(path)!))
    await resource.commit(text)
    return resource
  }
  const editJson = (path: string, text: string) =>
    editProjectJson(projectLifetime.capture()!, documents, path, () => text)
  /** Holds back the next write until `finish`. */
  function slowWrite() {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    fs.writeText.mockImplementationOnce(async (path, text) => {
      started.resolve()
      await finish.promise
      files.set(path, text)
    })
    return { started: started.promise, finish: finish.resolve }
  }
  return {
    files,
    fs,
    project,
    applyChanges,
    documents,
    unsavedNow,
    edit,
    editBinary,
    editJson,
    slowWrite,
    notify,
    projectLifetime,
    publisher,
    apply: applyExplorerMutation
  }
}

/** Long enough for everything that doesn't wait for the slow write. */
const pause = () => new Promise(resolve => setTimeout(resolve, 10))

it.each([
  ['a file', 'BP/a/x.json', 'BP/a/y.json', 'BP/a/y.json'],
  ['its folder', 'BP/a', 'BP/b', 'BP/b/x.json']
])('renames %s after the save that is being written', async (_, path, to, moved) => {
  const f = fixture({ 'BP/a/x.json': '{}' })
  const resource = await f.edit('BP/a/x.json', '{"a":1}')
  const write = f.slowWrite()
  const save = resource.save()
  await write.started
  const rename = f.apply({ kind: 'rename', path, to })
  await pause()
  write.finish()
  await Promise.all([save, rename])
  expect([...f.files]).toEqual([[moved, '{"a":1}']])
  expect(resource.path).toBe(moved)
  expect(resource.snapshot().dirty).toBe(false)
})

it('saves to the new path when the save starts during the rename', async () => {
  const f = fixture({ 'a.json': '{}' })
  const resource = await f.edit('a.json', '{"a":1}')
  const { rename } = f.fs
  let save: Promise<boolean> | undefined
  f.fs.rename = async (from, to) => {
    await rename(from, to)
    save = resource.save()
    await pause()
  }
  await f.apply({ kind: 'rename', path: 'a.json', to: 'b.json' })
  expect(await save).toBe(true)
  expect([...f.files]).toEqual([['b.json', '{"a":1}']])
  expect(resource.snapshot().dirty).toBe(false)
})

it('can save again after a rename has failed', async () => {
  const f = fixture({ 'a.json': '{}' })
  const resource = await f.edit('a.json', '{"a":1}')
  f.fs.rename = async () => {
    throw new Error('busy')
  }
  await expect(f.apply({ kind: 'rename', path: 'a.json', to: 'b.json' })).rejects.toThrow('busy')
  expect(await resource.save()).toBe(true)
  expect([...f.files]).toEqual([['a.json', '{"a":1}']])
})

it.each(['BP/a/x.json', 'BP/a'])('deletes %s after the save that is being written', async path => {
  const f = fixture({ 'BP/a/x.json': '{}' })
  const resource = await f.edit('BP/a/x.json', '{"a":1}')
  const write = f.slowWrite()
  const save = resource.save()
  await write.started
  const remove = f.apply({ kind: 'delete', path })
  await pause()
  write.finish()
  await Promise.all([save, remove])
  expect([...f.files]).toEqual([])
})

it('renames a folder after a new file in it is written', async () => {
  const f = fixture({ 'BP/a/x.json': '{}' })
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  Object.assign(f.fs, {
    async createFile(path: string, text: string) {
      started.resolve()
      await finish.promise
      f.files.set(path, text)
    }
  })
  const create = f.apply({ kind: 'create', path: 'BP/a/new.json', content: '[]' })
  await started.promise
  const rename = f.apply({ kind: 'rename', path: 'BP/a', to: 'BP/b' })
  await pause()
  finish.resolve()
  await Promise.all([create, rename])
  expect([...f.files.keys()].sort()).toEqual(['BP/b/new.json', 'BP/b/x.json'])
})

it.each([
  ['BP/a/x.json', 'BP/a/y.json', 'BP/a/y.json'],
  ['BP/a', 'BP/b', 'BP/b/x.json']
])('copies %s after the save that is being written', async (path, to, copied) => {
  const f = fixture({ 'BP/a/x.json': '{}' })
  const resource = await f.edit('BP/a/x.json', '{"a":1}')
  const write = f.slowWrite()
  const save = resource.save()
  await write.started
  const copy = f.apply({ kind: 'copy', path, to })
  await pause()
  write.finish()
  await Promise.all([save, copy])
  expect(f.files.get(copied)).toBe('{"a":1}')
})

it('closes the files of a deleted folder', async () => {
  const f = fixture({ 'BP/a/x.json': '{}', 'BP/a/b/y.json': '{}', 'BP/ab.json': '{}' })
  for (const path of f.files.keys()) f.documents.open({ path, content: '{}', preview: false })
  await f.apply({ kind: 'delete', path: 'BP/a' })
  expect(f.documents.groupStore.listTabs().map(tab => tab.path)).toEqual(['BP/ab.json'])
  expect(f.documents.resources.documents().map(({ path }) => path)).toEqual(['BP/ab.json'])
})

it('closes the files of a deleted folder that have no tab yet', async () => {
  const f = fixture({ 'BP/a/x.json': '{}' })
  f.documents.openInBackground({ path: 'BP/a/x.json', content: '{}' })
  await f.apply({ kind: 'delete', path: 'BP/a' })
  expect(f.documents.resources.list()).toEqual([])
})

it('indexes the unsaved text of files that only a studio has open when their folder moves', async () => {
  const f = fixture({ 'BP/a/x.json': '{}' })
  const studio = f.documents.resources.acquireDocument('BP/a/x.json')
  await studio.resource.flush()
  await studio.resource.commit('{"unsaved":1}')
  f.applyChanges.mockClear()
  await f.apply({ kind: 'rename', path: 'BP/a', to: 'BP/b' })
  const changes = f.applyChanges.mock.calls.flatMap(([changes]) => changes)
  expect(JSON.stringify(changes)).toContain(JSON.stringify('{"unsaved":1}'))
  expect(studio.resource.path).toBe('BP/b/x.json')
  studio.release()
})

it('deletes a folder with unsaved files only if they may be discarded', async () => {
  const f = fixture({ 'BP/a/x.json': '{}', 'BP/a/y.json': '{}' })
  await f.edit('BP/a/x.json', '{"a":1}')
  await expect(f.apply({ kind: 'delete', path: 'BP/a' })).rejects.toThrow(
    'BP/a/x.json has unsaved changes. Save or revert them first.'
  )
  expect(f.files.size).toBe(2)
  await f.apply({ kind: 'delete', path: 'BP/a', discarded: f.unsavedNow('BP/a') })
  expect(f.files.size).toBe(0)
  expect(f.documents.groupStore.listTabs()).toEqual([])
})

it('closes an image with its file', async () => {
  const path = 'RP/a.png'
  const f = fixture({ [path]: 'pixels' })
  const { documents } = f
  documents.openEditorTab(createFileTab({ id: 'image', path }))
  const { resource } = documents.resources.acquire('texture:RP/a.png', () =>
    createProjectBinaryResource<Uint8Array>({
      identity: 'texture:RP/a.png',
      file: { path },
      decode: bytes => bytes,
      encode: async bytes => bytes,
      clone: bytes => bytes.slice(),
      services: editorServices()
    })
  )
  await resource.load(new Uint8Array([1]))
  await resource.commit(new Uint8Array([2]))
  await expect(f.apply({ kind: 'delete', path })).rejects.toThrow('unsaved changes')
  expect(documents.groupStore.listTabs()).toHaveLength(1)
  await f.apply({ kind: 'delete', path, discarded: f.unsavedNow(path) })
  expect(documents.groupStore.listTabs()).toEqual([])
})

it('keeps a file of a deleted folder open if it was edited after the discard', async () => {
  const f = fixture({ 'BP/a/x.json': '{}', 'BP/a/y.json': '{}' })
  await f.edit('BP/a/x.json', '{"a":1}')
  const edited = await f.edit('BP/a/y.json', '{"a":1}')
  const { remove } = f.fs
  f.fs.remove = async path => {
    await edited.commit('{"a":2}')
    await remove(path)
  }
  await f.apply({ kind: 'delete', path: 'BP/a', discarded: f.unsavedNow('BP/a') })
  expect(f.documents.groupStore.listTabs().map(tab => tab.path)).toEqual(['BP/a/y.json'])
  expect(edited.snapshot()).toMatchObject({ source: '{"a":2}', dirty: true })
  // The user decides whether to create the file again.
  expect(await edited.save()).toBe(false)
  expect(await edited.resolveConflict(false)).toBe(true)
  expect(await edited.save()).toBe(true)
  expect(Object.fromEntries(f.files)).toEqual({ 'BP/a/y.json': '{"a":2}' })
})

it('deletes no file that was edited after the discard', async () => {
  const f = fixture({ 'BP/a/x.json': '{}', 'BP/a/y.json': '{}' })
  const dirty = await f.edit('BP/a/x.json', '{"a":1}')
  f.documents.open({ path: 'BP/a/y.json', content: '{}', preview: false })
  const discarded = f.unsavedNow('BP/a')
  await f.documents.getResource('BP/a/y.json')!.commit('{"b":1}')
  const remove = (path: string) => f.apply({ kind: 'delete', path, discarded })
  await expect(remove('BP/a')).rejects.toThrow('BP/a/y.json has unsaved changes')
  await expect(remove('BP/a/y.json')).rejects.toThrow('BP/a/y.json has unsaved changes')
  await dirty.commit('{"a":2}')
  await expect(remove('BP/a/x.json')).rejects.toThrow('BP/a/x.json has unsaved changes')
  expect([...f.files.keys()]).toEqual(['BP/a/x.json', 'BP/a/y.json'])
  expect(f.documents.groupStore.listTabs()).toHaveLength(2)
})

const ANIMATION = 'RP/animations/a.json'
const CURVES = `salp/animation-curves/${ANIMATION}`
const TEXTURE = 'RP/textures/a.png'
const LAYERS = `art/layers/${TEXTURE}.layers`

it.each([
  ['an animation', ANIMATION, 'RP/animations/b.json', CURVES, 'RP/animations/b.json'],
  ['a folder of animations', 'RP/animations', 'RP/anims', CURVES, 'RP/anims/a.json']
])('moves the saved curves of %s with it', async (_, path, to, curves, moved) => {
  const f = fixture({ [ANIMATION]: '{}', [curves]: '{"old":1}' })
  const resource = await f.edit(curves, '{"new":1}')
  await f.apply({ kind: 'rename', path, to })
  const movedCurves = `salp/animation-curves/${moved}`
  expect(Object.fromEntries(f.files)).toEqual({ [moved]: '{}', [movedCurves]: '{"old":1}' })
  expect(resource.path).toBe(movedCurves)
  expect(f.documents.getResource(movedCurves)).toBe(resource)
  expect(await resource.save()).toBe(true)
  expect(f.files.get(movedCurves)).toBe('{"new":1}')
  expect(f.files.has(curves)).toBe(false)
})

it.each([
  ['a texture', TEXTURE, 'RP/textures/b.png', 'RP/textures/b.png'],
  ['a folder of textures', 'RP/textures', 'RP/images', 'RP/images/a.png']
])('moves the layers of %s with it', async (_, path, to, moved) => {
  const f = fixture({ [TEXTURE]: 'pixels', [LAYERS]: '{}' })
  await f.apply({ kind: 'rename', path, to })
  expect(Object.fromEntries(f.files)).toEqual({
    [moved]: 'pixels',
    [`art/layers/${moved}.layers`]: '{}'
  })
})

it.each(['rename', 'copy'] as const)(
  'leaves the layers of other textures alone when a file named like them has a %s',
  async kind => {
    const other = 'art/layers/RP/textures/b.png.layers'
    const layers = { [LAYERS]: '{"a":1}', [other]: '{"b":1}' }
    const f = fixture({ ...layers, [`${TEXTURE}.layers`]: 'text' })
    const resource = await f.edit(LAYERS, '{"a":2}')
    await f.apply({ kind, path: `${TEXTURE}.layers`, to: 'RP/textures/b.png.layers' })
    expect(Object.fromEntries(f.files)).toMatchObject(layers)
    expect(resource.path).toBe(LAYERS)
  }
)

it('moves a texture back with its layers when the project changes during the rename', async () => {
  const f = fixture({ [TEXTURE]: 'pixels', [LAYERS]: '{}' })
  const { rename } = f.fs
  f.fs.rename = async (from, to) => {
    await rename(from, to)
    if (from === TEXTURE) f.project.select(() => ({ ...f.project.projectNow(), id: 'next' }))
  }
  await expect(f.apply({ kind: 'rename', path: TEXTURE, to: 'RP/textures/b.png' })).rejects.toThrow(
    'stale'
  )
  expect(Object.fromEntries(f.files)).toEqual({ [TEXTURE]: 'pixels', [LAYERS]: '{}' })
})

it.each(['rename', 'copy'] as const)(
  'changes nothing when it cannot find out whether a folder has a %s',
  async kind => {
    const f = fixture({ [TEXTURE]: 'pixels', [LAYERS]: '{}' })
    const before = [...f.files]
    f.fs.list = async () => {
      throw new Error('Permission denied')
    }
    await expect(f.apply({ kind, path: 'RP/textures', to: 'RP/images' })).rejects.toThrow(
      'Permission denied'
    )
    expect([...f.files]).toEqual(before)
  }
)

const OTHER_LAYERS = 'art/layers/RP/textures/b.png.layers'

it.each(['rename', 'copy'] as const)(
  'leaves the layers of other textures alone when a folder named like them has a %s',
  async kind => {
    const layers = { [LAYERS]: '{"a":1}', [OTHER_LAYERS]: '{"b":1}' }
    const f = fixture({ ...layers, [`${TEXTURE}.layers/notes.txt`]: 'text' })
    const resource = await f.edit(LAYERS, '{"a":2}')
    await f.apply({ kind, path: `${TEXTURE}.layers`, to: 'RP/textures/b.png.layers' })
    expect(Object.fromEntries(f.files)).toMatchObject({
      ...layers,
      'RP/textures/b.png.layers/notes.txt': 'text'
    })
    expect(resource.path).toBe(LAYERS)
  }
)

it.each(['rename', 'copy'] as const)(
  'refuses the %s of a folder whose layers would replace those of another texture',
  async kind => {
    const f = fixture({ [TEXTURE]: 'pixels', [LAYERS]: '{}', 'art/layers/RP/b.png.layers': '{}' })
    const before = [...f.files]
    await expect(f.apply({ kind, path: 'RP/textures', to: 'RP/b.png.layers' })).rejects.toThrow(
      'art/layers/RP/b.png.layers belongs to another file'
    )
    expect([...f.files]).toEqual(before)
  }
)

it.each([
  ['rename', TEXTURE, 'RP/textures/b.png', { [LAYERS]: 'new', [OTHER_LAYERS]: 'old' }],
  ['copy', TEXTURE, 'RP/textures/b.png', { [LAYERS]: 'new', [OTHER_LAYERS]: 'old' }],
  [
    'rename',
    ANIMATION,
    'RP/animations/b.json',
    { [CURVES]: 'new', 'salp/animation-curves/RP/animations/b.json': 'old' }
  ]
] as const)('takes back a failed %s of %s', async (kind, path, to, studioFiles) => {
  const before = { [path]: 'saved', ...studioFiles }
  const f = fixture(before)
  const original = f.fs[kind]
  f.fs[kind] = async (from, to) => {
    if (from in studioFiles) throw new Error('Disk is full')
    await original(from, to)
  }
  await expect(f.apply({ kind, path, to })).rejects.toThrow('Disk is full')
  expect(Object.fromEntries(f.files)).toEqual(before)
})

it('finishes a copy while the new file is being saved', async () => {
  const f = fixture({ 'a.json': '{}' })
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  f.applyChanges.mockImplementationOnce(async () => {
    started.resolve()
    await finish.promise
    return { revision: 1 }
  })
  const copy = f.apply({ kind: 'copy', path: 'a.json', to: 'b.json' })
  await started.promise
  // The session gets the edit after the copy.
  const edit = f.edit('b.json', '{"b":1}')
  await pause()
  const save = f.documents.getResource('b.json')!.save()
  await pause()
  finish.resolve()
  const done = Promise.all([copy, edit, save]).then(() => 'done')
  expect(await Promise.race([done, pause().then(pause).then(pause)])).toBe('done')
  expect(f.files.get('b.json')).toBe('{"b":1}')
  expect(f.notify).toHaveBeenCalledWith('b.json', '{"b":1}')
})

it('saves the curves first when their animation is renamed during the save', async () => {
  const f = fixture({ [ANIMATION]: '{}', [CURVES]: '{}' })
  const resource = await f.edit(CURVES, '{"a":1}')
  const write = f.slowWrite()
  const save = resource.save()
  await write.started
  const rename = f.apply({ kind: 'rename', path: ANIMATION, to: 'RP/animations/b.json' })
  await pause()
  write.finish()
  await Promise.all([save, rename])
  expect(Object.fromEntries(f.files)).toEqual({
    'RP/animations/b.json': '{}',
    'salp/animation-curves/RP/animations/b.json': '{"a":1}'
  })
  expect(resource.snapshot().dirty).toBe(false)
})

it('moves no animation whose curves would land on an open file', async () => {
  const f = fixture({ [ANIMATION]: '{}', [CURVES]: '{}' })
  const there = 'salp/animation-curves/RP/animations/b.json'
  f.documents.open({ path: there, content: '{"draft":1}', baseline: null, dirty: true })
  const before = [...f.files]
  await expect(
    f.apply({ kind: 'rename', path: ANIMATION, to: 'RP/animations/b.json' })
  ).rejects.toThrow(`${there} is still open`)
  expect([...f.files]).toEqual(before)
})

it('replaces curves that a deleted animation has left at the new path', async () => {
  const left = 'salp/animation-curves/RP/animations/b.json'
  const f = fixture({ [ANIMATION]: '{}', [CURVES]: '{"mine":1}', [left]: '{"left":1}' })
  await f.apply({ kind: 'rename', path: ANIMATION, to: 'RP/animations/b.json' })
  expect(Object.fromEntries(f.files)).toEqual({
    'RP/animations/b.json': '{}',
    [left]: '{"mine":1}'
  })
})

it('moves an animation back when its curves cannot move', async () => {
  const f = fixture({ [ANIMATION]: '{}', [CURVES]: '{}' })
  const resource = await f.edit(ANIMATION, '{"a":1}')
  const { rename } = f.fs
  f.fs.rename = async (from, to) => {
    if (from === CURVES) throw new Error('Disk is full')
    await rename(from, to)
  }
  await expect(
    f.apply({ kind: 'rename', path: ANIMATION, to: 'RP/animations/b.json' })
  ).rejects.toThrow('Disk is full')
  expect(Object.fromEntries(f.files)).toEqual({ [ANIMATION]: '{}', [CURVES]: '{}' })
  expect(resource.path).toBe(ANIMATION)
  expect(await resource.save()).toBe(true)
})

it('copies the curves and layers of a duplicated file', async () => {
  const f = fixture({ [ANIMATION]: '{}', [CURVES]: '{"a":1}', [TEXTURE]: 'pixels', [LAYERS]: '{}' })
  await f.apply({ kind: 'copy', path: 'RP', to: 'RP copy' })
  await f.apply({ kind: 'copy', path: ANIMATION, to: 'RP/animations/b.json' })
  expect(Object.fromEntries(f.files)).toEqual({
    [ANIMATION]: '{}',
    [CURVES]: '{"a":1}',
    [TEXTURE]: 'pixels',
    [LAYERS]: '{}',
    'RP copy/animations/a.json': '{}',
    'salp/animation-curves/RP%20copy/animations/a.json': '{"a":1}',
    'RP copy/textures/a.png': 'pixels',
    'art/layers/RP copy/textures/a.png.layers': '{}',
    'RP/animations/b.json': '{}',
    'salp/animation-curves/RP/animations/b.json': '{"a":1}'
  })
})

it('copies the unsaved curves of an unsaved animation', async () => {
  const f = fixture({ [ANIMATION]: '{}', [CURVES]: '{}' })
  await f.edit(ANIMATION, '{"a":1}')
  await f.edit(CURVES, '{"b":1}')
  await f.apply({ kind: 'copy', path: ANIMATION, to: 'RP/animations/b.json' })
  expect(Object.fromEntries(f.files)).toEqual({
    [ANIMATION]: '{}',
    [CURVES]: '{}',
    'RP/animations/b.json': '{"a":1}',
    'salp/animation-curves/RP/animations/b.json': '{"b":1}'
  })
})

it('copies what the editors show of a folder and its studio files', async () => {
  const f = fixture({
    [ANIMATION]: '{}',
    [CURVES]: '{"a":1}',
    [TEXTURE]: 'pixels',
    [LAYERS]: '{"b":1}',
    'RP/saved.json': '{}'
  })
  await f.edit(ANIMATION, '{"a":2}')
  await f.edit(CURVES, '')
  await f.editBinary(TEXTURE, 'painted')
  const saved = Object.fromEntries(f.files)
  await f.apply({ kind: 'copy', path: 'RP', to: 'RP copy' })
  expect(Object.fromEntries(f.files)).toEqual({
    ...saved,
    'RP copy/animations/a.json': '{"a":2}',
    'salp/animation-curves/RP%20copy/animations/a.json': '',
    'RP copy/textures/a.png': 'painted',
    'art/layers/RP copy/textures/a.png.layers': '{"b":1}',
    'RP copy/saved.json': '{}'
  })
})

it('copies unsaved curves of a saved animation', async () => {
  const f = fixture({ [ANIMATION]: '{}' })
  await f.edit(CURVES, '{"b":1}')
  await f.apply({ kind: 'copy', path: ANIMATION, to: 'RP/animations/b.json' })
  expect(Object.fromEntries(f.files)).toEqual({
    [ANIMATION]: '{}',
    'RP/animations/b.json': '{}',
    'salp/animation-curves/RP/animations/b.json': '{"b":1}'
  })
})

it('renames a folder while a file in it saves another one with it', async () => {
  const f = fixture({ 'RP/flipbook.json': '{}' })
  const document = await f.edit('RP/flipbook.json', '{"a":1}')
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const { resource } = f.documents.resources.acquire('texture:RP/a.png', () =>
    createProjectBinaryResource<Uint8Array>({
      identity: 'texture:RP/a.png',
      file: { path: 'RP/a.png' },
      decode: bytes => bytes,
      encode: async bytes => bytes,
      clone: bytes => bytes.slice(),
      services: editorServices({
        async saveBytes({ path }) {
          started.resolve()
          await finish.promise
          f.files.set(path, 'pixels')
        }
      }),
      afterSave: async () => void (await document.save())
    })
  )
  await resource.restoreDraft(new Uint8Array([1]), null, null)
  const save = resource.save()
  await started.promise
  const rename = f.apply({ kind: 'rename', path: 'RP', to: 'Pack' })
  await pause()
  finish.resolve()
  await Promise.all([save, rename])
  expect(Object.fromEntries(f.files)).toEqual({
    'Pack/a.png': 'pixels',
    'Pack/flipbook.json': '{"a":1}'
  })
})

it('keeps what was typed during a save and a rename', async () => {
  const f = fixture({ 'a.json': '{}' })
  const resource = await f.edit('a.json', '{"a":1}')
  const write = f.slowWrite()
  const save = resource.save()
  await write.started
  await resource.commit('{"a":2}')
  const rename = f.apply({ kind: 'rename', path: 'a.json', to: 'b.json' })
  await pause()
  write.finish()
  await Promise.all([save, rename])
  expect([...f.files]).toEqual([['b.json', '{"a":1}']])
  expect(resource.snapshot()).toMatchObject({
    source: '{"a":2}',
    dirty: true,
    sourceConflict: false
  })
  expect(await resource.save()).toBe(true)
  expect([...f.files]).toEqual([['b.json', '{"a":2}']])
})

it('creates a file that was deleted before the save only if the user keeps the edit', async () => {
  const f = fixture({ 'a.json': '{}' })
  const { remove } = f.fs
  let save: Promise<boolean> | undefined
  const resource = await f.edit('a.json', '{}')
  f.fs.remove = async path => {
    await resource.commit('{"a":1}')
    save = resource.save()
    await remove(path)
  }
  await f.apply({ kind: 'delete', path: 'a.json' })
  expect(await save).toBe(false)
  expect([...f.files]).toEqual([])
  expect(f.documents.getResource('a.json')).toBe(resource)
  expect(resource.snapshot()).toMatchObject({
    source: '{"a":1}',
    dirty: true,
    sourceConflict: true,
    externalSourceText: null
  })
  expect(await resource.resolveConflict(false)).toBe(true)
  expect(await resource.save()).toBe(true)
  expect([...f.files]).toEqual([['a.json', '{"a":1}']])
})

it('leaves a file alone that somebody else has changed', async () => {
  const f = fixture({ 'a.json': '{}' })
  const resource = await f.edit('a.json', '{"a":1}')
  f.files.set('a.json', '{"outside":1}')
  expect(await resource.save()).toBe(false)
  expect(f.files.get('a.json')).toBe('{"outside":1}')
  expect(resource.snapshot()).toMatchObject({
    source: '{"a":1}',
    dirty: true,
    sourceConflict: true,
    externalSourceText: '{"outside":1}'
  })
})

it('knows what is on disk when the build session refuses a saved file', async () => {
  const f = fixture({ 'a.json': '{}' })
  const resource = await f.edit('a.json', '{"a":1}')
  f.applyChanges.mockRejectedValueOnce(new Error('busy'))
  await expect(resource.save()).rejects.toThrow('busy')
  expect(resource.snapshot()).toMatchObject({ dirty: true, sourceConflict: false })
  expect(resource.diskBaseline()).toBe('{"a":1}')
  expect(await resource.save()).toBe(true)
  expect(resource.snapshot().dirty).toBe(false)
})

it.each(['rename', 'delete'] as const)(
  'finishes the save of a binary file before a %s',
  async kind => {
    const f = fixture({ 'a.png': 'saved' })
    const resource = await f.editBinary('a.png', 'edited')
    const write = f.slowWrite()
    const save = resource.save()
    await write.started
    const change = f.apply(
      kind === 'rename' ? { kind, path: 'a.png', to: 'b.png' } : { kind, path: 'a.png' }
    )
    await pause()
    write.finish()
    await change
    expect(await save).toBe(true)
    expect([...f.files]).toEqual(kind === 'rename' ? [['b.png', 'edited']] : [])
  }
)

it('keeps a binary edit that is made while the save checks the disk', async () => {
  const f = fixture({ 'a.png': 'saved' })
  const resource = await f.editBinary('a.png', 'edited')
  const { readBytes } = f.fs
  f.fs.readBytes = async path => {
    f.fs.readBytes = readBytes
    await resource.commit('newer')
    return readBytes(path)
  }
  expect(await resource.save()).toBe(false)
  expect(f.files.get('a.png')).toBe('edited')
  expect(resource.snapshot()).toMatchObject({ value: 'newer', dirty: true, conflict: false })
  expect(await resource.save()).toBe(true)
  expect(f.files.get('a.png')).toBe('newer')
})

it('edits a closed JSON file and closes it again', async () => {
  const f = fixture({ 'config.json': '{}' })
  await f.editJson('config.json', '{"name":"new"}')
  expect(f.files.get('config.json')).toBe('{"name":"new"}')
  expect(f.documents.resources.list()).toEqual([])
})

it('leaves no hidden unsaved changes when a closed JSON file cannot be saved', async () => {
  const f = fixture({ 'config.json': '{}' })
  f.fs.writeText.mockRejectedValueOnce(new Error('disk full'))
  await expect(f.editJson('config.json', '{"name":"new"}')).rejects.toThrow('disk full')
  expect(f.files.get('config.json')).toBe('{}')
  expect(f.documents.unsavedWork.filesNow('everything')).toEqual([])
  expect(f.documents.resources.list()).toEqual([])
})

it('moves dirty bytes before publication and invalidates clean copies at both ends', async () => {
  const f = fixture({ 'RP/live.png': 'disk' })
  const { sources } = f.documents.controller
  sources.set('RP/live.png', new Uint8Array([2]))
  sources.setDocument('RP/clean.png', new Uint8Array([1]))
  sources.setDocument('Pack/cached.png', new Uint8Array([3]))
  f.applyChanges.mockImplementationOnce(async () => {
    expect(f.files.has('Pack/live.png')).toBe(true)
    expect(sources.getBytes('RP/live.png')).toBeNull()
    expect(sources.getBytes('RP/clean.png')).toBeNull()
    expect(sources.getBytes('Pack/cached.png')).toBeNull()
    expect(sources.getBytes('Pack/live.png')).toEqual(new Uint8Array([2]))
    return { revision: 1 }
  })
  await f.apply({ kind: 'rename', path: 'RP', to: 'Pack' })
  expect(f.applyChanges).toHaveBeenCalledOnce()
})

it('publishes the text of a document opened while the disk move is pending', async () => {
  const f = fixture({ 'BP/a/x.json': '{}' })
  const rename = f.fs.rename
  f.fs.rename = async (from, to) => {
    await f.edit('BP/a/x.json', '{"changed":true}')
    await rename(from, to)
  }
  await f.apply({ kind: 'rename', path: 'BP/a', to: 'BP/b' })
  expect(f.notify).toHaveBeenCalledWith('BP/b/x.json', '{"changed":true}')
})

it('renames a texture and its layers when the disk ignores case and refuses aliases', async () => {
  const f = fixture({ [TEXTURE]: 'pixels', [LAYERS]: '{}' })
  const { rename } = f.fs
  f.fs.exists = async path =>
    [...f.files.keys()].some(key => key.toLowerCase() === path.toLowerCase())
  f.fs.rename = async (from, to) => {
    if (await f.fs.exists(to)) throw new Error('Already exists')
    await rename(from, to)
  }
  await f.apply({ kind: 'rename', path: TEXTURE, to: 'RP/textures/A.png' })
  expect(Object.fromEntries(f.files)).toEqual({
    'RP/textures/A.png': 'pixels',
    'art/layers/RP/textures/A.png.layers': '{}'
  })
})
it.each(['rename', 'copy'] as const)(
  'leaves the first unsaved layer alone during a %s of a similarly named folder',
  async kind => {
    const path = TEXTURE + '.layers'
    const f = fixture({ [TEXTURE]: 'pixels', [path + '/notes']: 'notes' })
    const layer = await f.edit(LAYERS, 'draft')
    await f.apply({ kind, path, to: 'RP/other' })
    expect(layer.path).toBe(LAYERS)
    expect(layer.snapshot().source).toBe('draft')
    expect(f.files.has('art/layers/RP/other')).toBe(false)
  }
)
it('removes only newly created empty parents after a failed move', async () => {
  const f = fixture({ [TEXTURE]: 'pixels', [LAYERS]: '{}' })
  const directories = new Set<string>()
  const { rename, remove, list } = f.fs
  f.fs.createDirectory = async (path: string) => void directories.add(path)
  f.fs.list = async path => (directories.has(path) ? [] : list(path))
  f.fs.remove = async path => {
    directories.delete(path)
    await remove(path)
  }
  f.fs.rename = async (from, to) => {
    if (from === LAYERS) throw new Error('locked')
    await rename(from, to)
  }
  await expect(
    f.apply({ kind: 'rename', path: TEXTURE, to: 'RP/new/nested/b.png' })
  ).rejects.toThrow('locked')
  expect([...directories]).toEqual([])
  expect(f.files.get(TEXTURE)).toBe('pixels')
})
it.each([
  [TEXTURE, LAYERS],
  [ANIMATION, CURVES]
])('deletes the studio data of %s', async (path, data) => {
  const f = fixture({ [path]: 'source', [data]: 'saved' })
  await f.apply({ kind: 'delete', path })
  expect([...f.files]).toEqual([])
  expect(f.notify).toHaveBeenCalledWith(data, null)
})

it('keeps unsaved companion data and its file unless both can be discarded', async () => {
  const f = fixture({ [TEXTURE]: 'source', [LAYERS]: 'saved' })
  const layer = await f.edit(LAYERS, 'draft')
  await expect(f.apply({ kind: 'delete', path: TEXTURE })).rejects.toThrow('unsaved changes')
  expect(layer.snapshot().source).toBe('draft')
  expect(f.files.get(TEXTURE)).toBe('source')
})

it('restores a companion if deleting its owner fails', async () => {
  const f = fixture({ [TEXTURE]: 'source', [LAYERS]: 'saved' })
  const { remove } = f.fs
  f.fs.remove = async path => {
    if (path === TEXTURE) throw new Error('locked')
    await remove(path)
  }
  await expect(f.apply({ kind: 'delete', path: TEXTURE })).rejects.toThrow('locked')
  expect(Object.fromEntries(f.files)).toEqual({ [TEXTURE]: 'source', [LAYERS]: 'saved' })
})

it('keeps clipboard entries under their new folder after a move', async () => {
  const f = fixture({ [TEXTURE]: 'pixels' })
  const clipboard = newLifetime().run(() =>
    f.documents.explorerClipboard.forProject(() => 'project')
  )
  clipboard.set([{ path: TEXTURE, kind: 'file' }], 'copy')
  await f.apply({ kind: 'rename', path: 'RP', to: 'Pack' })
  expect(clipboard.current()?.items).toEqual([{ path: 'Pack/textures/a.png', kind: 'file' }])
})

it('reserves and releases every destination together when a move fails', async () => {
  const f = fixture({ [ANIMATION]: '{}', [CURVES]: '{}' })
  const paths = ['RP/b.json', 'salp/animation-curves/RP/b.json', 'art/layers/RP/b.json.layers']
  const open = (path: string) =>
    f.documents.resources.acquireDocument(path, { initialSource: '{}' })
  f.fs.rename = async () => {
    for (const path of paths) expect(() => open(path)).toThrow('is being moved')
    throw new Error('Locked')
  }
  await expect(f.apply({ kind: 'rename', path: ANIMATION, to: 'RP/b.json' })).rejects.toThrow(
    'Locked'
  )
  for (const path of paths) open(path).release()
})

async function renameFunction(callers: string[], duringMove?: () => void) {
  const from = 'old.mcfunction',
    to = 'new.mcfunction'
  const f = fixture(Object.fromEntries([...callers, from].map(path => [path, 'function old'])))
  const { client, project } = await connectProject()
  const warn = vi.fn()
  const dropFile = vi.fn((path: string) => client.dropFile(uriOf(path)))
  const owner = { project: f.project.projectNow(), isCurrent: () => true }
  const callbacks = createProjectLanguageOperations({
    lifetime: f.projectLifetime,
    documents: f.documents,
    captureFileChangeNotifications: f.publisher.captureFileChangeNotifications,
    rename: async change => {
      await f.apply(change)
      duringMove?.()
    },
    dropFile,
    fileListChanged: f.publisher.fileListChanged,
    toast: { add: warn }
  })
  Object.assign(project, {
    documentOf: callbacks.documentOf,
    workspaceDocuments: callbacks.workspaceDocuments,
    applyTextEdits: (edits, move) => callbacks.applyTextEdits!(edits, owner, move),
    renameFile: (from, to, content) =>
      Promise.resolve(callbacks.renameFile!(from, to, content, owner))
  } satisfies Partial<WorkspaceFiles>)
  for (const path of callers) {
    f.documents.open({ path, content: 'function old', preview: false })
    client.hold(uriOf(path), 'mcfunction', callbacks.documentOf(path)!)
  }
  const apply = () =>
    client.edits.apply(
      {
        documentChanges: [
          ...callers.map(path => ({
            textDocument: { uri: uriOf(path), version: null },
            edits: [
              {
                range: { start: { line: 0, character: 9 }, end: { line: 0, character: 12 } },
                newText: 'new'
              }
            ]
          })),
          { kind: 'rename', oldUri: uriOf(from), newUri: uriOf(to) }
        ]
      },
      client.edits.texts()
    )
  return {
    ...f,
    from,
    to,
    owner,
    warn,
    dropFile,
    apply,
    source: (path: string) => callbacks.documentOf(path)?.text.toString()
  }
}

it.each(
  [['main.mcfunction'], ['main.mcfunction', 'other.mcfunction', 'old.mcfunction']].map(callers => ({
    callers
  }))
)('undoes a file rename and its callers together ($callers)', async ({ callers }) => {
  try {
    const f = await renameFunction(callers)
    if (callers.includes(f.from))
      await f.documents.getResource(f.from)!.commit('function old # draft')
    expect(await f.apply()).toBe(true)
    f.owner.isCurrent = () => false
    expect(f.source(callers[0]!)).toBe('function new')
    await f.documents.controller.undo()
    expect(f.files.has(f.from)).toBe(true)
    expect(f.files.has(f.to)).toBe(false)
    for (const path of callers)
      expect(f.source(path)).toBe(path === f.from ? 'function old # draft' : 'function old')
    await f.documents.controller.redo()
    expect(f.files.has(f.to)).toBe(true)
    expect(f.source(callers[0]!)).toBe('function new')
    if (callers.includes(f.from)) expect(f.source(f.to)).toBe('function new # draft')
    expect(f.dropFile.mock.calls.flat()).toEqual([f.from, f.to, f.from])
  } finally {
    closeEditors()
  }
})

it('keeps new files in the old location and reports a failed undo move', async () => {
  try {
    const f = await renameFunction(['main.mcfunction'])
    expect(await f.apply()).toBe(true)
    f.files.set(f.from, 'other')
    await f.documents.controller.undo()
    expect(f.source('main.mcfunction')).toBe('function old')
    expect(f.files.get(f.from)).toBe('other')
    expect(f.warn).toHaveBeenCalledWith(
      expect.objectContaining({ description: expect.stringContaining(f.to) })
    )
  } finally {
    closeEditors()
  }
})

it('takes the move back if the connection ends during the rename', async () => {
  try {
    const f = await renameFunction(['main.mcfunction'], () => {
      f.owner.isCurrent = () => false
    })
    expect(await f.apply()).toBe(false)
    expect(f.files.has(f.from)).toBe(true)
    expect(f.files.has(f.to)).toBe(false)
    expect(f.source('main.mcfunction')).toBe('function old')
  } finally {
    closeEditors()
  }
})

it('undoes from one editor and leaves a caller with newer edits alone', async () => {
  try {
    const f = await renameFunction(['main.mcfunction', 'other.mcfunction'])
    expect(await f.apply()).toBe(true)
    await f.documents.getResource('other.mcfunction')!.commit('function new # edited')
    const view = new EditorModel(f.documents.getResource('main.mcfunction')!.document)
    view.undo()
    await vi.waitFor(() => expect(f.files.has(f.from)).toBe(true))
    expect(f.source('main.mcfunction')).toBe('function old')
    expect(f.source('other.mcfunction')).toBe('function new # edited')
  } finally {
    closeEditors()
  }
})

it('keeps a changed caller and rolls the file back before applying the text plan', async () => {
  try {
    const f = await renameFunction(['main.mcfunction', 'other.mcfunction'], () => {
      if (f.files.has(f.to))
        f.documents
          .getResource('other.mcfunction')!
          .document.edit({ changes: [{ from: 0, to: 0, insert: Text.of('# ') }] })
    })
    expect(await f.apply()).toBe(false)
    expect(f.files.has(f.from)).toBe(true)
    expect(f.source('main.mcfunction')).toBe('function old')
    expect(f.source('other.mcfunction')).toBe('# function old')
  } finally {
    closeEditors()
  }
})

it('reports a renamed file that disappeared before undo', async () => {
  try {
    const f = await renameFunction(['main.mcfunction'])
    expect(await f.apply()).toBe(true)
    f.files.delete(f.to)
    await f.documents.controller.undo()
    expect(f.source('main.mcfunction')).toBe('function old')
    expect(f.warn).toHaveBeenCalledWith(
      expect.objectContaining({ description: expect.stringContaining(f.to) })
    )
  } finally {
    closeEditors()
  }
})
