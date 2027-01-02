import { editorCatalog } from '../../test/editors'
import { editorServices } from '../../test/editorServices'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { savesText } from '../../test/savedFiles'
// @vitest-environment jsdom
import { createProjectLifetime } from '~/project/projectOperation'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'

import { flushPromises, mountOwner } from '../../test/owner'

import { flush } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { classifyBedrockFile } from '@salplabs/ide-runtime/browser'
import { createOpenedFileStore, type OpenedFile } from './openedFiles'
import { filesFromDrop } from './browserOpenedFiles'
import { listenFileLaunch, pickOpenedFiles } from './fileLaunch'
import { createWorkspaceDocuments } from '../../test/workspace'
import { useFileIntake } from './useFileIntake'

vi.mock('@salplabs/ide-runtime/browser', async original => ({
  ...(await original<typeof import('@salplabs/ide-runtime/browser')>()),
  classifyBedrockFile: vi.fn()
}))
vi.mock('./fileLaunch', () => ({
  listenFileLaunch: vi.fn(async () => vi.fn()),
  pickOpenedFiles: vi.fn(async () => [])
}))
vi.mock('./browserOpenedFiles', () => ({ filesFromDrop: vi.fn(async () => []) }))

const cleanup: (() => Promise<void>)[] = []
beforeEach(() => {
  vi.mocked(classifyBedrockFile).mockReset().mockResolvedValue('entity')
  vi.mocked(filesFromDrop).mockReset().mockResolvedValue([])
  vi.mocked(pickOpenedFiles).mockReset().mockResolvedValue([])
  vi.mocked(listenFileLaunch).mockClear()
})
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose()
})

function setup(hasProject = true, initialWorkspaceReady?: Promise<void>) {
  const storage = new Map<string, Uint8Array>()
  const directories = new Set<string>()
  const documents = createWorkspaceDocuments()
  const fs = {
    exists: vi.fn(async (path: string) => storage.has(path) || directories.has(path)),
    createDirectory: vi.fn(async (path: string) => {
      directories.add(path)
    }),
    writeBytes: vi.fn(async (path: string, bytes: Uint8Array) => {
      storage.set(path, bytes)
    })
  }
  const opened = {
    id: 'project',
    origin: 'native',
    locationKey: '/projects/demo',
    fs,
    session: { applyChanges: vi.fn(async () => ({ revision: 1 })) }
  } as unknown as OpenedProject
  const project = createTestProjectWorkspace(hasProject ? opened : null)
  if (hasProject) documents.startProject(opened)
  const files = createOpenedFileStore(editorCatalog().tabs)
  const imported = vi.fn()
  const workspace = {
    ...project,
    importArchive: vi.fn<
      (name: string, read: () => Promise<Uint8Array | null>) => Promise<typeof opened | null>
    >(async (name, read) => {
      const bytes = await read()
      if (bytes) imported(name, bytes)
      return null
    })
  }
  const open = vi.fn(async (path: string) => {
    if (files.isLoose(path)) documents.open({ path, content: 'text', preview: false })
  })
  const changed = vi.fn(async () => {})
  const refresh = vi.fn(async () => {})
  const add = vi.fn()
  const packRoots = vi.fn(() => ({ behaviorPack: 'packs/behavior', resourcePack: 'RP' }))
  let intake!: ReturnType<typeof useFileIntake>
  const wrapper = mountOwner(() => {
    intake = useFileIntake({
      workspace: workspace as never,
      lifetime: createProjectLifetime(project as never, documents),
      documents,
      files,
      initialWorkspaceReady,
      packRoots,
      open,
      captureFileChangeNotifications: () => changed,
      refresh,
      toast: { add }
    })
  })
  cleanup.push(async () => {
    wrapper.unmount()
    await documents.dispose()
  })
  return {
    intake,
    packRoots,
    workspace,
    documents,
    files,
    open,
    changed,
    refresh,
    fs,
    storage,
    add,
    imported,
    opened,
    wrapper
  }
}
const file = (name: string, content = '{"minecraft:entity": {}}'): OpenedFile => ({
  id: crypto.randomUUID(),
  name,
  read: vi.fn(async () => new TextEncoder().encode(content)),
  write: vi.fn(async () => {})
})

it('releases native grants after intake unless a tab still needs them', async () => {
  const f = setup()
  const original = { ...file('loose.txt'), release: vi.fn() }
  const duplicate = { ...original, release: vi.fn() }
  const project = { ...file('cow.json'), path: '/projects/demo/cow.json', release: vi.fn() }
  const failed = { ...file('failed.txt'), release: vi.fn() }
  const archive = { ...file('demo.zip'), release: vi.fn() }
  f.open.mockImplementation(async path => {
    if (path.endsWith('loose.txt')) f.documents.open({ path, content: 'text', preview: false })
  })
  vi.mocked(pickOpenedFiles).mockResolvedValueOnce([original, project, failed, archive])
  await f.intake.pick()
  const path = f.open.mock.calls[0]![0]
  expect(f.files.list()).toEqual([path])
  for (const entry of [project, failed, archive]) expect(entry.release).toHaveBeenCalledOnce()
  await vi.mocked(listenFileLaunch).mock.calls[0]![0]([duplicate])
  expect(duplicate.release).toHaveBeenCalledOnce()
  expect(original.release).not.toHaveBeenCalled()
  f.files.retainShown(new Set([path]))
  f.files.retainShown(new Set())
  expect(original.release).toHaveBeenCalledOnce()
})

it('forgets a picked browser file that could not be opened', async () => {
  const f = setup()
  f.open.mockImplementation(async () => {})
  vi.mocked(pickOpenedFiles).mockResolvedValueOnce([file('failed.txt')])
  await f.intake.pick()
  expect(f.files.list()).toEqual([])
})

it('releases picks abandoned while waiting for the workspace', async () => {
  const ready = Promise.withResolvers<void>()
  const f = setup(true, ready.promise)
  const picked = { ...file('pick.json'), release: vi.fn() }
  vi.mocked(pickOpenedFiles).mockResolvedValueOnce([picked])
  const picking = f.intake.pick()
  f.wrapper.unmount()
  ready.resolve()
  await picking
  expect(picked.release).toHaveBeenCalledOnce()
})

it('opens loose files without creating a project and keeps their save destination', async () => {
  const f = setup(false)
  const input = file('arbitrary.json')
  await f.intake.accept([input])
  const path = f.open.mock.calls[0]![0]
  expect(path).toMatch(/^__opened__\/[^/]+\/arbitrary.json$/)
  expect(f.workspace.projectNow()).toBeNull()
  expect(f.workspace.importArchive).not.toHaveBeenCalled()
  await f.files.writeText(path, 'changed')
  expect(input.write).toHaveBeenCalledWith(new TextEncoder().encode('changed'))
})

it.each(['before restore', 'during restore'])(
  'retains an OS launch arriving %s until the initial project restore finishes',
  async timing => {
    const ready = Promise.withResolvers<undefined>()
    const f = setup(false, ready.promise)
    const restored = { ...f.opened, id: 'restored' }
    if (timing === 'during restore') f.documents.startProject(null)
    const input = file('launched.json')
    const onLaunch = vi.mocked(listenFileLaunch).mock.calls[0]![0]
    const delivering = Promise.resolve(onLaunch([input]))
    await flushPromises()
    expect(f.open).not.toHaveBeenCalled()
    expect(f.files.count()).toBe(0)
    f.documents.startProject(null)
    f.documents.startProject(restored)
    f.workspace.select(() => restored)
    ready.resolve(undefined)
    await delivering
    expect(f.workspace.projectNow()).toBe(restored)
    expect(f.open.mock.calls[0]![0]).toMatch(/\/launched\.json$/)
    expect(f.files.count()).toBe(1)
  }
)

it('delivers an OS launch as a loose file when initial restore finishes without a project', async () => {
  const ready = Promise.withResolvers<undefined>()
  const f = setup(false, ready.promise)
  const input = file('launched.json')
  const delivering = Promise.resolve(vi.mocked(listenFileLaunch).mock.calls[0]![0]([input]))
  ready.resolve(undefined)
  await delivering
  expect(f.workspace.projectNow()).toBeNull()
  expect(f.open.mock.calls[0]![0]).toMatch(/\/launched\.json$/)
})

it('opens an OS launch standalone while a project is active instead of asking', async () => {
  const f = setup(true, Promise.resolve())
  const input = file('launched.json')
  await vi.mocked(listenFileLaunch).mock.calls[0]![0]([input])
  expect(f.open.mock.calls[0]![0]).toMatch(/^__opened__\/[^/]+\/launched\.json$/)
  expect(f.fs.writeBytes).not.toHaveBeenCalled()
  expect(f.files.count()).toBe(1)
})

it('imports files into the definition scope and configured pack, avoids collisions and opens each result', async () => {
  const f = setup()
  f.storage.set('packs/behavior/entities/custom.json', new Uint8Array())
  const importing = f.intake.accept([file('custom.json')], undefined, 'import')
  f.packRoots.mockReturnValue({ behaviorPack: 'other', resourcePack: 'RP' })
  await importing
  expect(f.add.mock.calls).toEqual([])
  expect(classifyBedrockFile).toHaveBeenCalledWith('custom.json', '{"minecraft:entity": {}}')
  const path = f.fs.writeBytes.mock.calls[0]![0]
  expect(path).toMatch(/^packs\/behavior\/entities\/custom.+\.json$/)
  expect(f.fs.createDirectory).toHaveBeenCalledWith('packs/behavior/entities')
  expect(f.changed).toHaveBeenCalledWith(path, '{"minecraft:entity": {}}', { revision: 1 })
  expect(f.open).toHaveBeenCalledWith(path)
  expect(f.storage.get('packs/behavior/entities/custom.json')).toEqual(new Uint8Array())
})

it('honors an explicit explorer folder instead of guessing', async () => {
  const f = setup()
  await f.intake.accept([file('custom.json')], 'packs/behavior/entities/bosses')
  expect(classifyBedrockFile).not.toHaveBeenCalled()
  expect(f.packRoots).not.toHaveBeenCalled()
  expect(f.open).toHaveBeenCalledWith('packs/behavior/entities/bosses/custom.json')
})

it('opens an existing native project document without copying it', async () => {
  const f = setup()
  const input = {
    ...file('custom.json'),
    path: '/projects/demo/packs/behavior/entities/custom.json'
  }
  await f.intake.accept([input])
  expect(f.open).toHaveBeenCalledWith('packs/behavior/entities/custom.json')
  expect(input.read).not.toHaveBeenCalled()
  expect(f.fs.writeBytes).not.toHaveBeenCalled()
})

it.each([
  { destination: 'RP/manual', intent: 'open' as const },
  { destination: undefined, intent: 'import' as const }
])(
  'copies an existing native project file for a deliberate import ($intent, $destination)',
  async ({ destination, intent }) => {
    const f = setup()
    const original = 'packs/behavior/entities/custom.json'
    const originalBytes = new TextEncoder().encode('{"original":true}')
    f.storage.set(original, originalBytes)
    const input = { ...file('custom.json'), path: `/projects/demo/${original}` }
    await f.intake.accept([input], destination, intent)
    expect(input.read).toHaveBeenCalledOnce()
    expect(f.fs.writeBytes).toHaveBeenCalledOnce()
    const copied = f.fs.writeBytes.mock.calls[0]![0]
    if (destination) expect(copied).toBe(`${destination}/custom.json`)
    else expect(copied).toMatch(/^packs\/behavior\/entities\/custom.+\.json$/)
    expect(f.storage.get(original)).toBe(originalBytes)
    expect(f.open).toHaveBeenCalledWith(copied)
  }
)

it.each(['brproject', 'mcpack', 'mcaddon', 'mctemplate', 'mcworld', 'zip'])(
  'imports a .%s as a new project even over an explorer folder',
  async extension => {
    const f = setup()
    const input = file(`example.${extension}`, 'archive')
    await f.intake.accept([input], 'RP/textures')
    expect(f.workspace.importArchive).toHaveBeenCalledOnce()
    expect(f.imported).toHaveBeenCalledWith(input.name, new TextEncoder().encode('archive'))
    expect(f.fs.writeBytes).not.toHaveBeenCalled()
  }
)

it('honors a cancelled unsaved-changes decision', async () => {
  const f = setup()
  f.workspace.importArchive.mockResolvedValueOnce(null)
  const input = file('example.mcaddon')
  await f.intake.accept([input])
  expect(input.read).not.toHaveBeenCalled()
  expect(f.imported).not.toHaveBeenCalled()
})

it('does not write into a later project or after unmount while a file read is pending', async () => {
  const f = setup()
  let finish!: (bytes: Uint8Array) => void
  const input = {
    ...file('custom.json'),
    read: vi.fn(
      () =>
        new Promise<Uint8Array>(resolve => {
          finish = resolve
        })
    )
  }
  const pending = f.intake.accept([input], undefined, 'import')
  await vi.waitFor(() => expect(input.read).toHaveBeenCalled())
  f.wrapper.unmount()
  finish(new Uint8Array([1]))
  await pending
  expect(f.fs.writeBytes).not.toHaveBeenCalled()
  expect(f.open).not.toHaveBeenCalled()
})

it('silently cancels an in-flight import after switching projects', async () => {
  const f = setup()
  const reading = Promise.withResolvers<Uint8Array>()
  const input = { ...file('pending.json'), read: vi.fn(() => reading.promise) }
  const pending = f.intake.accept([input, file('remaining.json')], undefined, 'import')
  await vi.waitFor(() => expect(input.read).toHaveBeenCalledOnce())
  const next = { ...f.opened, id: 'other' }
  f.workspace.select(() => next)
  f.documents.startProject(null)
  f.documents.startProject(next)
  reading.resolve(new TextEncoder().encode('{}'))
  await pending
  expect(f.fs.writeBytes).not.toHaveBeenCalled()
  expect(f.open).not.toHaveBeenCalled()
  expect(f.add).not.toHaveBeenCalled()
})

it('continues opening the remaining files when one file fails', async () => {
  const f = setup()
  const bad = {
    ...file('bad.json'),
    read: vi.fn(async () => {
      throw new Error('Unreadable file')
    })
  }
  await f.intake.accept([bad, file('good.json')], undefined, 'import')
  expect(f.add).toHaveBeenCalledWith(expect.objectContaining({ description: 'Unreadable file' }))
  expect(f.open).toHaveBeenCalledWith('packs/behavior/entities/good.json')
})

it('opens an external file standalone while a project is active', async () => {
  const f = setup()
  const input = file('external.json')
  await f.intake.accept([input])
  expect(input.read).not.toHaveBeenCalled()
  const path = f.open.mock.calls[0]![0]
  expect(path).toMatch(/^__opened__\/[^/]+\/external.json$/)
  expect(f.workspace.projectNow()).toBe(f.opened)
  expect(f.fs.writeBytes).not.toHaveBeenCalled()
  await f.files.writeText(path, 'saved original')
  expect(input.write).toHaveBeenCalledWith(new TextEncoder().encode('saved original'))
})

it('opens the imported copy when no tab is left to adopt', async () => {
  const f = setup()
  f.open.mockImplementation(async () => {})
  const input = file('external.json')
  await f.intake.accept([input])
  const opened = f.open.mock.calls[0]![0]
  const adopt = vi.spyOn(f.documents, 'adoptExternalPath')
  await f.intake.importOpened(opened)
  expect(f.fs.writeBytes).toHaveBeenCalledWith(
    'packs/behavior/entities/external.json',
    new TextEncoder().encode('{"minecraft:entity": {}}')
  )
  expect(adopt).toHaveBeenCalledExactlyOnceWith(opened, 'packs/behavior/entities/external.json')
  expect(f.open).toHaveBeenLastCalledWith('packs/behavior/entities/external.json')
  expect(f.refresh).toHaveBeenCalledOnce()
  expect(input.write).not.toHaveBeenCalled()
})

it('keeps the adopted tab session and its unsaved edits, then saves into the project', async () => {
  const f = setup()
  const input = file('external.json', '{"value":1}')
  await f.intake.accept([input])
  const opened = f.open.mock.calls[0]![0]
  const saved = new Map<string, string>()
  f.documents.resources.bindServices(
    editorServices({
      saveText: savesText(async (target, text) => {
        saved.set(target, text)
        return true
      })
    })
  )
  const { tab } = f.documents.open({ path: opened, content: '{"value":1}', preview: false })
  const session = f.documents.tabHost.acquire(tab)
  const resource = f.documents.getResource(opened)!
  await resource.flush()
  expect(await resource.commit('{"value":2}')).toBe(true)
  const overlay = new TextEncoder().encode('{"value":2}')
  f.documents.controller.sources.setDocument(opened, overlay, true)
  await f.intake.importOpened(opened)
  expect(f.open).toHaveBeenCalledOnce()
  expect(tab.path).toBe('packs/behavior/entities/external.json')
  expect(f.documents.controller.sources.getBytes(opened)).toBeNull()
  expect(f.documents.controller.sources.getBytes(tab.path)).toEqual(overlay)
  expect(f.documents.tabHost.acquire(tab)).toBe(session)
  expect(f.documents.getResource(tab.path)).toBe(resource)
  expect(new TextDecoder().decode(f.storage.get(tab.path))).toBe('{"value":1}')
  expect(await resource.save()).toBe(true)
  expect(saved.get(tab.path)).toBe('{"value":2}')
  expect(input.write).not.toHaveBeenCalled()
})

it('reports a failed tab import as an import error', async () => {
  const f = setup()
  const input = {
    ...file('external.json'),
    read: vi.fn(async () => {
      throw new Error('Unreadable file')
    })
  }
  await f.intake.accept([input])
  const adopt = vi.spyOn(f.documents, 'adoptExternalPath')
  await f.intake.importOpened(f.open.mock.calls[0]![0])
  expect(f.add).toHaveBeenCalledWith(
    expect.objectContaining({ title: 'Could not import file', description: 'Unreadable file' })
  )
  expect(adopt).not.toHaveBeenCalled()
})

it('refuses to import an opened external file without a project', async () => {
  const f = setup(false)
  await f.intake.accept([file('external.json')])
  await expect(f.intake.importOpened(f.open.mock.calls[0]![0])).rejects.toThrow(
    'Open a project before importing files'
  )
  await expect(f.intake.importOpened('__opened__/missing/file.json')).rejects.toThrow(
    'File is not open'
  )
})

it.each(['project switch', 'activation reset'])(
  'discards deliberate imports queued behind a pending import after a %s',
  async reason => {
    const f = setup()
    const reading = Promise.withResolvers<Uint8Array>()
    const first = f.intake.accept(
      [{ ...file('first.json'), read: vi.fn(() => reading.promise) }],
      undefined,
      'import'
    )
    await flushPromises()
    const queuedFile = file('queued.json')
    const queued = f.intake.accept([queuedFile], 'original-project/folder', 'import')
    if (reason === 'project switch') {
      const next = { ...f.opened, id: 'other' }
      f.workspace.select(() => next)
      f.documents.startProject(null)
      f.documents.startProject(next)
    } else {
      await f.documents.disposeActivation()
      f.documents.startProject(f.opened)
    }
    reading.resolve(new TextEncoder().encode('{}'))
    await Promise.all([first, queued])
    expect(queuedFile.read).not.toHaveBeenCalled()
    expect(f.fs.writeBytes).not.toHaveBeenCalled()
  }
)

it.each(['brproject', 'mcpack', 'mcaddon', 'mctemplate', 'mcworld', 'zip'])(
  'imports a picked .%s archive on an empty library after initial restore settles',
  async extension => {
    const ready = Promise.withResolvers<undefined>()
    const f = setup(false, ready.promise)
    const picker = Promise.withResolvers<OpenedFile[]>()
    vi.mocked(pickOpenedFiles).mockReturnValueOnce(picker.promise)
    const input = file(`example.${extension}`, 'archive')
    const picking = f.intake.pick()
    await flushPromises()
    expect(pickOpenedFiles).toHaveBeenCalledOnce()
    f.documents.startProject(null)
    ready.resolve(undefined)
    await flushPromises()
    picker.resolve([input])
    await picking
    expect(f.imported).toHaveBeenCalledWith(input.name, new TextEncoder().encode('archive'))
    expect(f.open).not.toHaveBeenCalled()
  }
)

it.each(['pick', 'pickImport'] as const)(
  'imports a .mcaddon via %s on an empty library when restore rebinds during the picker',
  async method => {
    const ready = Promise.withResolvers<undefined>()
    const f = setup(false, ready.promise)
    const picker = Promise.withResolvers<OpenedFile[]>()
    vi.mocked(pickOpenedFiles).mockReturnValueOnce(picker.promise)
    const input = file('example.mcaddon', 'archive')
    const picking = method === 'pick' ? f.intake.pick() : f.intake.pickImport()
    await flushPromises()
    expect(pickOpenedFiles).toHaveBeenCalledOnce()
    f.documents.startProject(null)
    ready.resolve(undefined)
    picker.resolve([input])
    await picking
    expect(f.imported).toHaveBeenCalledWith(input.name, new TextEncoder().encode('archive'))
  }
)

it('keeps a deliberate file picker tied to the project that requested it', async () => {
  const f = setup()
  const picker = Promise.withResolvers<OpenedFile[]>()
  vi.mocked(pickOpenedFiles).mockReturnValueOnce(picker.promise)
  const picking = f.intake.pickImport('original-project/folder')
  const next = { ...f.opened, id: 'other' }
  f.workspace.select(() => next)
  f.documents.startProject(null)
  f.documents.startProject(next)
  const input = file('picked.json')
  picker.resolve([input])
  await picking
  expect(input.read).not.toHaveBeenCalled()
  expect(f.fs.writeBytes).not.toHaveBeenCalled()
})

it('keeps a deliberate import when restore rebinds the same project during the picker', async () => {
  const ready = Promise.withResolvers<undefined>()
  const f = setup(true, ready.promise)
  const picker = Promise.withResolvers<OpenedFile[]>()
  vi.mocked(pickOpenedFiles).mockReturnValueOnce(picker.promise)
  const input = file('picked.json', '{"minecraft:entity": {}}')
  const picking = f.intake.pickImport('original-project/folder')
  await flushPromises()
  f.documents.startProject(null)
  f.documents.startProject(f.opened)
  ready.resolve(undefined)
  picker.resolve([input])
  await picking
  expect(f.fs.writeBytes).toHaveBeenCalled()
  expect(f.open).toHaveBeenCalled()
})

it('continues a batch across its own successful archive activations', async () => {
  const f = setup()
  for (const id of ['first-import', 'second-import']) {
    f.workspace.importArchive.mockImplementationOnce(async () => {
      const next = { ...f.opened, id }
      f.documents.startProject(null)
      f.documents.startProject(next)
      f.workspace.select(() => next)
      return next
    })
  }
  await f.intake.accept(
    [file('first.mcpack'), file('second.mcpack'), file('after.json')],
    'chosen-folder',
    'import'
  )
  expect(f.workspace.importArchive).toHaveBeenCalledTimes(2)
  expect(f.workspace.projectNow()?.id).toBe('second-import')
  expect(f.open).toHaveBeenCalledWith('chosen-folder/after.json')
})

it('does not adopt an unrelated project when an archive activation is superseded', async () => {
  const f = setup()
  const ready = Promise.withResolvers<typeof f.opened | null>()
  f.workspace.importArchive.mockReturnValueOnce(ready.promise)
  const remaining = file('remaining.json')
  const importing = f.intake.accept([file('first.mcpack'), remaining], 'chosen-folder', 'import')
  await vi.waitFor(() => expect(f.workspace.importArchive).toHaveBeenCalledOnce())
  const next = { ...f.opened, id: 'unrelated' }
  f.workspace.select(() => next)
  f.documents.startProject(null)
  f.documents.startProject(next)
  ready.resolve(null)
  await importing
  expect(remaining.read).not.toHaveBeenCalled()
  expect(f.fs.writeBytes).not.toHaveBeenCalled()
})

function dropSurface(className: string) {
  const element = document.createElement('div')
  element.className = className
  const content = document.createElement('div')
  element.append(content)
  document.body.append(element)
  cleanup.push(async () => element.remove())
  return content
}

function dropEvent(types: string[] = ['Files']): DragEvent {
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: { types } })
  return event as DragEvent
}

it('opens a file dropped onto the code editor before its input handler can insert the file text', async () => {
  const f = setup(false)
  const input = file('dropped.json')
  vi.mocked(filesFromDrop).mockResolvedValue([input])
  const surface = dropSurface('pegea')
  const insertFileText = vi.fn((event: Event) => event.preventDefault())
  surface.addEventListener('drop', insertFileText)
  const event = dropEvent()
  surface.dispatchEvent(event)
  expect(filesFromDrop).toHaveBeenCalledExactlyOnceWith(event)
  expect(event.defaultPrevented).toBe(true)
  expect(insertFileText).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(f.open).toHaveBeenCalledOnce())
  expect(f.open.mock.calls[0]![0]).toMatch(/\/dropped\.json$/)
  expect(f.files.count()).toBe(1)
})

it('claims external files over visual editor groups before their native drop handlers consume them', async () => {
  const f = setup(false)
  vi.mocked(filesFromDrop).mockResolvedValue([file('visual-drop.json')])
  const surface = dropSurface('visual-editor')
  surface.parentElement!.setAttribute('data-salp-editor-group', 'visual')
  const consumeDrop = vi.fn((event: Event) => event.preventDefault())
  surface.addEventListener('drop', consumeDrop)
  surface.dispatchEvent(dropEvent())
  expect(consumeDrop).not.toHaveBeenCalled()
  expect(filesFromDrop).toHaveBeenCalledOnce()
  await vi.waitFor(() => expect(f.open).toHaveBeenCalledOnce())
})

it('keeps delayed drop handles tied to the project that received the drop', async () => {
  const f = setup()
  const handles = Promise.withResolvers<OpenedFile[]>()
  vi.mocked(filesFromDrop).mockReturnValueOnce(handles.promise)
  const surface = dropSurface('pegea')
  surface.dispatchEvent(dropEvent())
  const next = { ...f.opened, id: 'other' }
  f.workspace.select(() => next)
  f.documents.startProject(null)
  f.documents.startProject(next)
  const input = file('late-drop.json')
  handles.resolve([input])
  await flushPromises()
  expect(input.read).not.toHaveBeenCalled()
  expect(f.fs.writeBytes).not.toHaveBeenCalled()
})

it('keeps Explorer drop handlers in control of their selected import directory', async () => {
  const f = setup()
  const input = file('dropped.json')
  const surface = dropSurface('explorer')
  surface.parentElement!.setAttribute('data-salp-drop-zone', 'explorer')
  const importIntoDirectory = vi.fn((event: Event) => {
    event.preventDefault()
    event.stopPropagation()
    void f.intake.accept([input], 'packs/behavior/entities/bosses')
  })
  surface.addEventListener('drop', importIntoDirectory)
  surface.dispatchEvent(dropEvent())
  expect(importIntoDirectory).toHaveBeenCalledOnce()
  expect(filesFromDrop).not.toHaveBeenCalled()
  await vi.waitFor(() =>
    expect(f.open).toHaveBeenCalledWith('packs/behavior/entities/bosses/dropped.json')
  )
})

it('leaves internal text drags inside the code editor with its input handler', () => {
  const f = setup(false)
  const surface = dropSurface('pegea')
  const moveSelection = vi.fn((event: Event) => event.preventDefault())
  surface.addEventListener('drop', moveSelection)
  surface.dispatchEvent(dropEvent(['text/plain']))
  expect(moveSelection).toHaveBeenCalledOnce()
  expect(filesFromDrop).not.toHaveBeenCalled()
  expect(f.open).not.toHaveBeenCalled()
})

it('removes the editor drop interception when its intake component unmounts', () => {
  const f = setup(false)
  const surface = dropSurface('pegea')
  const editorDrop = vi.fn()
  surface.addEventListener('drop', editorDrop)
  f.wrapper.unmount()
  surface.dispatchEvent(dropEvent())
  expect(editorDrop).toHaveBeenCalledOnce()
  expect(filesFromDrop).not.toHaveBeenCalled()
  expect(f.open).not.toHaveBeenCalled()
})

it('leaves in-page drags that WebKit reports as Files with their own drop targets', async () => {
  setup(false)
  const surface = dropSurface('pegea')
  surface.parentElement!.setAttribute('data-salp-editor-group', 'text')
  const dropTab = vi.fn((event: Event) => event.preventDefault())
  surface.addEventListener('drop', dropTab)
  surface.dispatchEvent(new Event('dragstart', { bubbles: true }))
  const over = new Event('dragover', { bubbles: true, cancelable: true })
  Object.defineProperty(over, 'dataTransfer', { value: { types: ['Files'] } })
  surface.dispatchEvent(over)
  expect(over.defaultPrevented).toBe(false)
  expect(surface.parentElement!.hasAttribute('data-drop-active')).toBe(false)
  surface.dispatchEvent(dropEvent())
  expect(dropTab).toHaveBeenCalledOnce()
  expect(filesFromDrop).not.toHaveBeenCalled()
  // Once the in-page drag settles, OS file drops are claimed again.
  window.dispatchEvent(new Event('dragend'))
  await new Promise(resolve => setTimeout(resolve, 0))
  surface.dispatchEvent(dropEvent())
  expect(filesFromDrop).toHaveBeenCalledOnce()
})

it('ignores OS file drops outside every drop zone and cancels navigation', () => {
  const f = setup(false)
  const surface = dropSurface('sidebar')
  const over = new Event('dragover', { bubbles: true, cancelable: true })
  const transfer = { types: ['Files'], dropEffect: 'copy' }
  Object.defineProperty(over, 'dataTransfer', { value: transfer })
  surface.dispatchEvent(over)
  expect(over.defaultPrevented).toBe(true)
  expect(transfer.dropEffect).toBe('none')
  const event = dropEvent()
  surface.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)
  expect(filesFromDrop).not.toHaveBeenCalled()
  expect(f.open).not.toHaveBeenCalled()
})

it('highlights only the hovered drop zone and clears it when the drag leaves the window', () => {
  setup(false)
  const surface = dropSurface('library')
  surface.parentElement!.setAttribute('data-salp-drop-zone', 'library')
  const over = new Event('dragover', { bubbles: true, cancelable: true })
  Object.defineProperty(over, 'dataTransfer', { value: { types: ['Files'] } })
  surface.dispatchEvent(over)
  expect(surface.parentElement!.hasAttribute('data-drop-active')).toBe(true)
  window.dispatchEvent(new Event('dragleave'))
  expect(surface.parentElement!.hasAttribute('data-drop-active')).toBe(false)
})

it('accepts only project archives on the library and reports other files', async () => {
  const f = setup()
  const surface = dropSurface('library')
  surface.parentElement!.setAttribute('data-salp-drop-zone', 'library')
  vi.mocked(filesFromDrop).mockResolvedValue([file('notes.json')])
  surface.dispatchEvent(dropEvent())
  await vi.waitFor(() => expect(f.add).toHaveBeenCalled())
  expect(f.open).not.toHaveBeenCalled()
  expect(f.workspace.importArchive).not.toHaveBeenCalled()
  vi.mocked(filesFromDrop).mockResolvedValue([file('pack.mcaddon')])
  surface.dispatchEvent(dropEvent())
  await vi.waitFor(() => expect(f.workspace.importArchive).toHaveBeenCalledOnce())
})

it('imports an archive dropped on onboarding that covers the library', async () => {
  const f = setup(false)
  const library = dropSurface('library')
  library.parentElement!.setAttribute('data-salp-drop-zone', 'library')
  const tour = dropSurface('tour')
  tour.setAttribute('data-drop-through', '')
  const button = tour.appendChild(document.createElement('button'))
  document.elementsFromPoint = () => [button, tour, library]
  const over = new Event('dragover', { bubbles: true, cancelable: true })
  const transfer = { types: ['Files'], dropEffect: 'none' }
  Object.defineProperty(over, 'dataTransfer', { value: transfer })
  button.dispatchEvent(over)
  expect(transfer.dropEffect).toBe('copy')
  expect(library.parentElement!.hasAttribute('data-drop-active')).toBe(true)
  vi.mocked(filesFromDrop).mockResolvedValue([file('pack.mcaddon')])
  button.dispatchEvent(dropEvent())
  await vi.waitFor(() => expect(f.workspace.importArchive).toHaveBeenCalledOnce())
})

it('imports an archive dropped on a modal dialog that makes the library inert', async () => {
  const f = setup(false)
  const library = dropSurface('library').parentElement!
  library.setAttribute('data-salp-drop-zone', 'library')
  library.setAttribute('inert', '')
  library.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100)
  const dialog = dropSurface('dialog')
  dialog.setAttribute('data-drop-through', '')
  // Browsers leave inert elements out.
  document.elementsFromPoint = () => [dialog, document.documentElement]
  vi.mocked(filesFromDrop).mockResolvedValue([file('pack.mcaddon')])
  const drop = (x: number) =>
    dialog.dispatchEvent(Object.assign(dropEvent(), { clientX: x, clientY: 50 }))
  drop(150)
  expect(filesFromDrop).not.toHaveBeenCalled()
  drop(50)
  await vi.waitFor(() => expect(f.workspace.importArchive).toHaveBeenCalledOnce())
})

it('opens editor drops without asking whether to import them', async () => {
  const f = setup()
  vi.mocked(filesFromDrop).mockResolvedValue([file('loose.json')])
  dropSurface('pegea').dispatchEvent(dropEvent())
  await vi.waitFor(() => expect(f.open).toHaveBeenCalled())
  expect(f.fs.writeBytes).not.toHaveBeenCalled()
})

it('opens a dropped file where the split monitor last hovered, then tabs the rest into that group', async () => {
  const f = setup()
  const dnd = await import('~/workbench/editor/dnd')
  vi.mocked(filesFromDrop).mockResolvedValue([file('first.json'), file('second.json')])
  const monitor = dnd.installFileDropMonitor({})
  dnd.setSalpDropHover(() => ({ groupId: 'g1', mode: 'after' }))
  flush()
  dropSurface('pegea').dispatchEvent(dropEvent())
  await vi.waitFor(() => expect(f.open).toHaveBeenCalledTimes(2))
  expect((f.open.mock.calls as unknown[][])[0]![1]).toEqual({ groupId: 'g1', mode: 'after' })
  expect((f.open.mock.calls as unknown[][])[1]![1]).toEqual({ groupId: 'g1', mode: 'open' })
  flush()
  expect(dnd.salpDropHover()).toBeNull()
  monitor()
})

it('leaves composer drops inside editor groups to the composer', async () => {
  const f = setup()
  const surface = dropSurface('pegea')
  surface.parentElement!.setAttribute('data-salp-editor-group', 'agent')
  surface.setAttribute('data-salp-drop-zone', 'composer')
  const consume = vi.fn((event: Event) => {
    event.preventDefault()
    event.stopPropagation()
  })
  surface.addEventListener('drop', consume)
  surface.dispatchEvent(dropEvent())
  await flushPromises()
  expect(consume).toHaveBeenCalledOnce()
  expect(filesFromDrop).not.toHaveBeenCalled()
  expect(f.open).not.toHaveBeenCalled()
})

it('accepts a loose file while the previous session is being released', async () => {
  const f = setup(false)
  const { activeProject } = f.documents
  const gate = Promise.withResolvers<void>()
  const dispose = vi.fn(() => gate.promise)
  f.documents.startProject({ ...f.opened, session: { ...f.opened.session, dispose } })
  const next = { ...f.opened, id: 'next', session: { ...f.opened.session, dispose: vi.fn() } }
  const switching = activeProject
    .activate({ guard: (_, __, select) => select((_, commit) => commit()), reportCleanup: vi.fn() })
    .change({ prepare: () => next })
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
  try {
    await f.intake.accept([file('during.txt')])
    expect(f.open).toHaveBeenCalledOnce()
  } finally {
    gate.resolve()
    await switching
  }
  expect(f.documents.groupStore.listTabs()[0]?.path).toMatch(/during\.txt$/)
  await activeProject.close()
})
