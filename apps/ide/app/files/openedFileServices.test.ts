import { createEditorDefinitionRegistry } from '../../test/editorRegistry'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { flush } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import { mountOwner } from '../../test/owner'
import { provideProjectEditors } from '../../test/projectEditors'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createProjectBinaryResource } from '~/workbench/resources/binaryResource'
import { createProjectDocumentResource } from '~/workbench/resources/editorResources'
import type { EditorServices } from '~/workbench/resources/editorServices'

vi.mock('@salplabs/ide-runtime/browser', async original => ({
  ...(await original<typeof import('@salplabs/ide-runtime/browser')>()),
  parseJsonc: async (source: string) => JSON.parse(source),
  parseTextureSet: async () => ({})
}))

const fixtures: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of fixtures.splice(0)) await close()
})

function fixture(project: OpenedProject | null = null) {
  const wrapper = mountOwner(() =>
    provideProjectEditors({ workspace: createTestProjectWorkspace<unknown>(project) })
  )
  const { openedFiles: files, ...editors } = wrapper.value
  const read = vi.fn<() => Promise<Uint8Array>>(async () =>
    new TextEncoder().encode('{"disk":true}')
  )
  const write = vi.fn<(bytes: Uint8Array) => Promise<void>>(async () => {})
  const path = files.add({ id: 'external', name: 'custom.json', read, write })
  fixtures.push(async () => {
    wrapper.unmount()
    await editors.documents.dispose()
  })
  return { ...editors, files, path, read, write, wrapper }
}

it('reads canonical text and binary overlays through every standalone editor context', async () => {
  const f = fixture()
  expect(await f.contexts().model.readText(f.path)).toBe('{"disk":true}')
  f.documents.open({ path: f.path, content: '{"live":true}', preview: false })
  const live = f.documents.getResource(f.path)!
  await live.commit('{"unsaved":true}')
  expect(await f.contexts().model.readText(f.path)).toBe('{"unsaved":true}')
  expect(await f.contexts().particle.readText(f.path)).toBe('{"unsaved":true}')
  expect(await f.editors().readText(f.path)).toBe('{"unsaved":true}')
  const bytes = new Uint8Array([1, 2, 3])
  f.documents.controller.sources.set(f.path, bytes)
  expect(await f.contexts().texture.readBytes(f.path)).toEqual(bytes)
  expect(await f.contexts().particle.readBytes(f.path)).toEqual(bytes)
  expect(await f.contexts().model.listFiles!()).toEqual([f.path])
  expect(f.editors().project?.fs).toBe(f.files.owner.fs)
})

it('releases preview assets with the project, which all studios share', async () => {
  const f = fixture()
  const old = f.contexts().model.assetStore!
  const disposeOld = vi.spyOn(old, 'dispose')
  const clearing = f.documents.disposeActivation()
  // Retirement is a command invariant, with no native-effect settlement gap.
  expect(disposeOld).toHaveBeenCalledOnce()
  await clearing
  const current = f.contexts().model.assetStore!
  expect(current).not.toBe(old)
  expect(f.contexts().particle.assetStore).toBe(current)
  expect(f.contexts().texture.assetStore).toBe(current)
})

it('rejects reads and listings through a retired standalone context', async () => {
  const f = fixture()
  const old = f.contexts().model
  await f.documents.disposeActivation()
  f.documents.open({ path: f.path, content: '{"nextActivation":true}', preview: false })
  await expect(old.readText(f.path)).rejects.toThrow()
  await expect(old.readBytes(f.path)).rejects.toThrow()
  await expect(old.listFiles!()).rejects.toThrow()
  expect(await f.contexts().model.readText(f.path)).toBe('{"nextActivation":true}')
})

it('rejects an original byte read if its document activation closes while awaiting storage', async () => {
  const f = fixture()
  let finish!: (bytes: Uint8Array) => void
  f.read.mockReturnValueOnce(
    new Promise(resolve => {
      finish = resolve
    })
  )
  const reading = f.contexts().texture.readBytes(f.path)
  await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  await f.documents.disposeActivation()
  finish(new Uint8Array([4]))
  await expect(reading).rejects.toThrow()
})

it('publishes standalone binary and text overlays into the canonical source owner', async () => {
  const f = fixture()
  const sources = f.documents.controller.sources
  const changed = vi.fn()
  const stop = sources.subscribe(f.path, changed)
  const bytes = new Uint8Array([1, 2])
  f.editors().publishBinaryOverlay(f.path, bytes, true)
  bytes[0] = 99
  expect(await f.contexts().texture.readBytes(f.path)).toEqual(new Uint8Array([1, 2]))
  expect(sources.capture()).toEqual([
    { path: f.path, kind: 'binary-overlay', bytes: new Uint8Array([1, 2]) }
  ])
  const source = '{"name":"日本語"}'
  await f.editors().publishOverlay(f.path, source, true)
  expect(sources.getBytes(f.path)).toEqual(new TextEncoder().encode(source))
  expect(f.documents.getResource(f.path)).toBeUndefined()
  expect(changed).toHaveBeenCalledTimes(2)
  await expect(async () =>
    f.editors().publishBinaryOverlay('unopened.png', new Uint8Array([3]), true)
  ).rejects.toThrow('File is not open')
  stop()
})

it('saves the captured bytes to the original host and cleans only that saved source', async () => {
  const f = fixture()
  const bytes = new Uint8Array([1, 2])
  f.editors().publishBinaryOverlay(f.path, bytes, true)
  const saving = f.editors().saveBytes({ path: f.path }, bytes)
  bytes[0] = 99
  await saving
  expect(f.write).toHaveBeenCalledWith(new Uint8Array([1, 2]))
  expect(f.documents.controller.sources.getBytes(f.path)).toEqual(new Uint8Array([1, 2]))
  expect(f.documents.controller.sources.capture()).toEqual([])
})

it('keeps later image edits dirty while an earlier host write completes', async () => {
  const f = fixture()
  const disk = Promise.withResolvers<void>()
  f.write.mockReturnValueOnce(disk.promise)
  f.editors().publishBinaryOverlay(f.path, new Uint8Array([1]), true)
  const saving = f.editors().saveBytes({ path: f.path }, new Uint8Array([1]))
  await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce())
  f.editors().publishBinaryOverlay(f.path, new Uint8Array([2]), true)
  disk.resolve()
  await saving
  expect(f.write).toHaveBeenCalledWith(new Uint8Array([1]))
  expect(f.documents.controller.sources.capture()).toEqual([
    { path: f.path, kind: 'binary-overlay', bytes: new Uint8Array([2]) }
  ])
})

it('serializes saves for one original file and cleans the final completed snapshot', async () => {
  const f = fixture()
  const firstDisk = Promise.withResolvers<void>()
  const secondDisk = Promise.withResolvers<void>()
  f.write.mockReturnValueOnce(firstDisk.promise).mockReturnValueOnce(secondDisk.promise)
  f.editors().publishBinaryOverlay(f.path, new Uint8Array([1]), true)
  const first = f.editors().saveBytes({ path: f.path }, new Uint8Array([1]))
  f.editors().publishBinaryOverlay(f.path, new Uint8Array([2]), true)
  const second = f.editors().saveBytes({ path: f.path }, new Uint8Array([2]))
  await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce())
  firstDisk.resolve()
  await first
  await vi.waitFor(() => expect(f.write).toHaveBeenCalledTimes(2))
  expect(f.documents.controller.sources.capture()).toEqual([
    { path: f.path, kind: 'binary-overlay', bytes: new Uint8Array([2]) }
  ])
  secondDisk.resolve()
  await second
  expect(f.write.mock.calls.map(([bytes]) => [...bytes])).toEqual([[1], [2]])
  expect(f.documents.controller.sources.capture()).toEqual([])
})

it('retains the dirty overlay when the original host rejects a save', async () => {
  const f = fixture()
  const denied = new Error('Original file is read-only')
  f.write.mockRejectedValueOnce(denied)
  f.editors().publishBinaryOverlay(f.path, new Uint8Array([1]), true)
  await expect(f.editors().saveBytes({ path: f.path }, new Uint8Array([1]))).rejects.toBe(denied)
  expect(f.documents.controller.sources.capture()).toEqual([
    { path: f.path, kind: 'binary-overlay', bytes: new Uint8Array([1]) }
  ])
})

it('rejects publication and saving through resource services from a retired activation', async () => {
  const f = fixture()
  const old = f.editors()
  await f.documents.disposeActivation()
  await expect(async () =>
    old.publishBinaryOverlay(f.path, new Uint8Array([1]), true)
  ).rejects.toThrow('stale')
  await expect(async () => old.publishOverlay(f.path, '{}', true)).rejects.toThrow('stale')
  await expect(old.saveBytes({ path: f.path }, new Uint8Array([1]))).rejects.toThrow('stale')
  expect(f.write).not.toHaveBeenCalled()
  expect(f.documents.controller.sources.capture()).toEqual([])
})

it.each([false, true])(
  'preserves an admitted original save after activation replacement without cleaning newer sources (failure: %s)',
  async fails => {
    const f = fixture()
    const disk = Promise.withResolvers<void>()
    f.write.mockReturnValueOnce(disk.promise)
    f.editors().publishBinaryOverlay(f.path, new Uint8Array([1]), true)
    let settled = false
    const failure = new Error('Original storage disconnected')
    const saving = f.editors().saveBytes({ path: f.path }, new Uint8Array([1]))
    void saving.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    const result = fails
      ? expect(saving).rejects.toBe(failure)
      : expect(saving).resolves.toBeUndefined()
    await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce())
    const queued = f.editors().saveBytes({ path: f.path }, new Uint8Array([3]))
    const queuedResult = expect(queued).rejects.toThrow('stale')
    f.documents.startProject(null)
    flush()
    f.editors().publishBinaryOverlay(f.path, new Uint8Array([2]), true)
    expect(settled).toBe(false)
    if (fails) disk.reject(failure)
    else disk.resolve()
    await Promise.all([result, queuedResult])
    expect(f.write).toHaveBeenCalledExactlyOnceWith(new Uint8Array([1]))
    expect(f.documents.controller.sources.capture()).toEqual([
      { path: f.path, kind: 'binary-overlay', bytes: new Uint8Array([2]) }
    ])
  }
)

/** The same while a project is open. */
function mixedFixture() {
  const fs = {
    readText: vi.fn(async (_path: string) => '{"project":true}'),
    readBytes: vi.fn(async (_path: string) => new Uint8Array([8, 9])),
    writeText: vi.fn(async (_path: string, _text: string) => {}),
    writeBytes: vi.fn(async (_path: string, _bytes: Uint8Array) => {})
  }
  const applyChanges = vi.fn(async (_changes: readonly unknown[]) => {})
  const owner = { id: 'project', fs, session: { applyChanges } } as unknown as OpenedProject
  return { ...fixture(owner), project: { owner, ...fs, applyChanges } }
}

it('reads external geometry and text alongside a project without changing its authored identity', async () => {
  const f = mixedFixture()
  const controller = f.documents.controller
  const context = f.editors()
  expect(context.project).toBe(f.project.owner)
  expect(f.documents.controller.project).toBe(context.project)
  expect(await f.contexts().model.readText(f.path)).toBe('{"disk":true}')
  expect((await f.contexts().model.assetStore!.readAssetJson(f.path)).source).toEqual({
    disk: true
  })
  f.read.mockResolvedValue(new TextEncoder().encode('{"minecraft:geometry":[]}'))
  f.documents.open({ path: f.path, content: '{"minecraft:geometry":[]}', preview: false })
  const geometry = f.documents.getResource(f.path)!
  const editedGeometry = '{"minecraft:geometry":[{"description":{}}]}'
  await geometry.commit(editedGeometry)
  expect(await f.contexts().model.assetStore!.readAssetText(f.path)).toBe(editedGeometry)
  expect(await geometry.save()).toBe(true)
  expect(geometry.dirty.value).toBe(false)
  expect(f.write).toHaveBeenCalledExactlyOnceWith(new TextEncoder().encode(editedGeometry))
  expect(f.project.writeBytes).not.toHaveBeenCalled()
  expect(f.project.readText).not.toHaveBeenCalled()
  expect(await f.editors().readText('RP/models/project.geo.json')).toBe('{"project":true}')
  expect(f.project.readText).toHaveBeenCalledExactlyOnceWith('RP/models/project.geo.json')
  const extra = f.files.add({
    id: 'external-notes',
    name: 'notes.txt',
    read: async () => new TextEncoder().encode('notes'),
    write: vi.fn()
  })
  expect(await f.editors().readText(extra)).toBe('notes')
  expect(f.editors()).toBe(context)
  expect(f.documents.controller).toBe(controller)
  expect(controller.project).toBe(f.project.owner)
})

it('exposes all model lookup ports without an open project', async () => {
  const f = fixture()
  const model = f.contexts().model
  expect(await model.requestLightningCacheData({ fileType: 'geometry', path: f.path })).toEqual({})
  expect(
    await model.requestLightningFind({
      fileType: 'geometry',
      cacheKey: 'identifier',
      matches: ['demo:loose']
    })
  ).toEqual([])
  expect(
    await model.requestLightningFindMultiple({
      fileTypes: ['geometry'],
      cacheKey: 'identifier',
      matches: ['demo:loose']
    })
  ).toEqual([])
  expect(await model.requestModelAssets(f.path)).toEqual({ seedIdentifiers: [], owners: [] })
})

it('routes PNG bytes, overlays and saves to the original host while project assets retain their ports', async () => {
  const f = mixedFixture()
  const read = vi.fn(async () => new Uint8Array([1, 2, 3]))
  const write = vi.fn(async (_bytes: Uint8Array) => {})
  const path = f.files.add({ id: 'external-png', name: 'original.png', read, write })
  expect(await f.contexts().texture.readBytes(path)).toEqual(new Uint8Array([1, 2, 3]))
  expect(f.project.readBytes).not.toHaveBeenCalled()
  const bytesChanged = vi.fn()
  const stop = f.editors().subscribeBytes(path, bytesChanged)
  f.editors().publishBinaryOverlay(path, new Uint8Array([4, 5]), true)
  expect(bytesChanged).not.toHaveBeenCalled()
  expect(await f.contexts().texture.readBytes(path)).toEqual(new Uint8Array([4, 5]))
  await f.editors().saveBytes({ path }, new Uint8Array([4, 5]))
  expect(write).toHaveBeenCalledExactlyOnceWith(new Uint8Array([4, 5]))
  expect(f.project.writeBytes).not.toHaveBeenCalled()
  expect(f.project.applyChanges).not.toHaveBeenCalled()
  const projectPath = 'RP/textures/project.png'
  expect(await f.contexts().texture.readBytes(projectPath)).toEqual(new Uint8Array([8, 9]))
  f.editors().publishBinaryOverlay(projectPath, new Uint8Array([8]), true)
  await vi.waitFor(() =>
    expect(f.project.applyChanges).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ path: projectPath })
    ])
  )
  stop()
})

it('does not probe the project filesystem for missing siblings of external files', async () => {
  const f = mixedFixture()
  const missing = f.path.replace('custom.json', 'custom.texture_set.json')
  await expect(f.contexts().model.readText(missing)).rejects.toThrow('File is not open')
  await expect(f.contexts().texture.readBytes(missing)).rejects.toThrow('File is not open')
  await expect(f.contexts().model.assetStore!.readAssetText(missing)).rejects.toThrow(
    'File is not open'
  )
  expect(f.project.readText).not.toHaveBeenCalled()
  expect(f.project.readBytes).not.toHaveBeenCalled()
})

it('keeps external save ports captured by mixed contexts within their original activation', async () => {
  const f = mixedFixture()
  const resources = f.editors()
  const particle = f.contexts().particle
  await f.documents.disposeActivation()
  await expect(resources.saveBytes({ path: f.path }, new Uint8Array([1]))).rejects.toThrow('stale')
  await expect(particle.writeBytes!(f.path, new Uint8Array([1]))).rejects.toThrow('stale')
  await expect(resources.readText(f.path)).rejects.toThrow('stale')
  expect(f.write).not.toHaveBeenCalled()
  expect(f.project.writeBytes).not.toHaveBeenCalled()
})

function imageResource(path: string, services: EditorServices, compareBytes = true) {
  return createProjectBinaryResource<Uint8Array>({
    identity: `image:${path}`,
    file: { path },
    services,
    decode: async bytes => bytes.slice(),
    encode: async bytes => bytes.slice(),
    clone: bytes => bytes.slice(),
    ...(compareBytes && {
      equals: (left: Uint8Array, right: Uint8Array) =>
        left.length === right.length && left.every((byte, index) => byte === right[index])
    })
  })
}

it('saves and discards a binary editor through its external handle while a project remains active', async () => {
  const f = mixedFixture()
  let disk = new Uint8Array([1, 2])
  const write = vi.fn(async (bytes: Uint8Array) => {
    disk = new Uint8Array(bytes)
  })
  const path = f.files.add({
    id: 'external-image-resource',
    name: 'source.png',
    read: async () => disk.slice(),
    write
  })
  const image = imageResource(path, f.editors())
  try {
    await image.load(disk)
    await image.commit(new Uint8Array([3, 4]))
    expect(image.dirty.value).toBe(true)
    expect(await f.contexts().texture.readBytes(path)).toEqual(new Uint8Array([3, 4]))
    expect(await image.save()).toBe(true)
    expect(image.dirty.value).toBe(false)
    expect(write).toHaveBeenCalledExactlyOnceWith(new Uint8Array([3, 4]))
    await image.commit(new Uint8Array([5, 6]))
    expect(await image.revert()).toBe(true)
    expect(image.value.value).toEqual(new Uint8Array([3, 4]))
    expect(image.dirty.value).toBe(false)
    expect(await f.contexts().texture.readBytes(path)).toEqual(new Uint8Array([3, 4]))
    expect(f.project.readBytes).not.toHaveBeenCalled()
    expect(f.project.writeBytes).not.toHaveBeenCalled()
    expect(f.documents.controller.project).toBe(f.project.owner)
  } finally {
    image.dispose()
  }
})

it('routes direct document-resource saves and reverts to the external text host', async () => {
  const f = mixedFixture()
  let disk = '{"disk":true}'
  f.read.mockImplementation(async () => new TextEncoder().encode(disk))
  f.write.mockImplementation(async bytes => {
    disk = new TextDecoder().decode(bytes)
  })
  const text = createProjectDocumentResource({
    identity: `text:${f.path}`,
    file: { path: f.path },
    initialSource: disk,
    services: f.editors()
  })
  try {
    await text.commit('{"saved":true}')
    expect(await text.save()).toBe(true)
    expect(text.dirty.value).toBe(false)
    expect(disk).toBe('{"saved":true}')
    await text.commit('{"discarded":true}')
    expect(await text.revert()).toBe(true)
    expect(text.source.value).toBe('{"saved":true}')
    expect(text.dirty.value).toBe(false)
    expect(f.project.writeText).not.toHaveBeenCalled()
    expect(f.project.writeBytes).not.toHaveBeenCalled()
    expect(f.project.readText).not.toHaveBeenCalled()
    expect(f.project.applyChanges).not.toHaveBeenCalled()
    expect(f.documents.controller.project).toBe(f.project.owner)
  } finally {
    text.dispose()
  }
})

it('reads the original of a project file from the project, until it closes', async () => {
  const f = mixedFixture()
  const editors = f.editors()
  expect(await editors.readExternalText('RP/entity/project.json')).toBe('{"project":true}')
  expect(await editors.readExternalBytes('RP/textures/project.png')).toEqual(new Uint8Array([8, 9]))
  expect(f.read).not.toHaveBeenCalled()
  await f.documents.disposeActivation()
  await expect(editors.readExternalText('RP/entity/project.json')).rejects.toThrow('stale')
  expect(f.project.readText).toHaveBeenCalledOnce()
})

function openExternalText(f: ReturnType<typeof fixture>) {
  const disk = { text: '{"original":true}' }
  f.read.mockImplementation(async () => new TextEncoder().encode(disk.text))
  f.write.mockImplementation(async bytes => {
    disk.text = new TextDecoder().decode(bytes)
  })
  f.documents.open({ path: f.path, content: disk.text, preview: false })
  const resource = f.documents.getResource(f.path)!
  return { resource, disk }
}

it('saves nothing over an original that another app stored in another encoding', async () => {
  const f = fixture()
  const { resource } = openExternalText(f)
  await resource.commit('{"salpEdit":true}')
  f.read.mockResolvedValue(new Uint8Array([0x22, 0xe9, 0x22]))
  await expect(resource.save()).rejects.toThrow('`custom.json` is not valid UTF-8')
  expect(f.write).not.toHaveBeenCalled()
  expect(resource.dirty.value).toBe(true)
})

it.each([false, true])(
  'preserves another app’s text edits instead of overwriting the original (project: %s)',
  async withProject => {
    const f = withProject ? mixedFixture() : fixture()
    const { resource, disk } = openExternalText(f)
    await resource.commit('{"salpEdit":true}')
    disk.text = '{"otherAppEdit":true}'
    expect(await resource.save()).toBe(false)
    expect(f.write).not.toHaveBeenCalled()
    expect(disk.text).toBe('{"otherAppEdit":true}')
    expect(resource.source.value).toBe('{"salpEdit":true}')
    expect(resource.sourceConflict.value).toBe(true)
    expect(resource.externalSourceText.value).toBe(disk.text)
    expect(resource.dirty.value).toBe(true)
    // An explicit Keep Mine choice admits a later write against the new baseline.
    expect(await resource.resolveConflict(false)).toBe(true)
    expect(await resource.save()).toBe(true)
    expect(disk.text).toBe('{"salpEdit":true}')
    expect(resource.dirty.value).toBe(false)
  }
)

it('does not write or publish a text conflict when its disk check finishes after activation reset', async () => {
  const f = fixture()
  const original = '{"original":true}'
  f.documents.open({ path: f.path, content: original, preview: false })
  const resource = f.documents.getResource(f.path)!
  await resource.commit('{"salpEdit":true}')
  let finish!: (bytes: Uint8Array) => void
  f.read.mockReturnValueOnce(
    new Promise(resolve => {
      finish = resolve
    })
  )
  const saving = f.editors().saveText(resource, resource.source.value)
  await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  f.documents.startProject(null)
  finish(new TextEncoder().encode('{"otherAppEdit":true}'))
  await expect(saving).rejects.toThrow('stale')
  expect(f.write).not.toHaveBeenCalled()
  expect(resource.sourceConflict.value).toBe(false)
})

it.each([false, true])(
  'preserves another app’s PNG edits through the existing binary conflict guard (project: %s)',
  async withProject => {
    const f = withProject ? mixedFixture() : fixture()
    let disk = new Uint8Array([1, 2])
    const write = vi.fn(async (bytes: Uint8Array) => {
      disk = new Uint8Array(bytes)
    })
    const path = f.files.add({
      id: 'externally-modified-image',
      name: 'texture.png',
      read: async () => disk.slice(),
      write
    })
    const resource = imageResource(path, f.editors())
    try {
      await resource.load(disk)
      await resource.commit(new Uint8Array([3, 4]))
      disk = new Uint8Array([5, 6])
      await expect(resource.save()).rejects.toThrow('Resolve the external file conflict')
      expect(write).not.toHaveBeenCalled()
      expect(disk).toEqual(new Uint8Array([5, 6]))
      expect(resource.value.value).toEqual(new Uint8Array([3, 4]))
      expect(resource.conflict.value).toBe(true)
      expect(resource.externalBytes.value).toEqual(disk)
      expect(resource.dirty.value).toBe(true)
    } finally {
      resource.dispose()
    }
  }
)

const resolutionCases = [false, true].flatMap(withProject =>
  [false, true].map(useDisk => ({ withProject, useDisk }))
)

it.each(resolutionCases)(
  'resolves original text conflicts with fresh disk bytes (project: $withProject, use disk: $useDisk)',
  async ({ withProject, useDisk }) => {
    const mixed = withProject ? mixedFixture() : null
    const f = mixed ?? fixture()
    const { resource, disk } = openExternalText(f)
    await resource.commit('{"mine":true}')
    disk.text = '{"otherApp":1}'
    expect(await resource.save()).toBe(false)
    expect(f.conflicts.choices()).toEqual([
      { path: f.path, displayPath: 'custom.json', label: 'custom.json' }
    ])
    // The resolution must use today's original, not the snapshot from the failed save.
    disk.text = '{"otherApp":2}'
    expect(await f.conflicts.resolve(f.path, useDisk)).toBe(true)
    expect(f.write).not.toHaveBeenCalled()
    expect(disk.text).toBe('{"otherApp":2}')
    expect(resource.source.value).toBe(useDisk ? disk.text : '{"mine":true}')
    expect(resource.observedDisk()).toBe(disk.text)
    expect(resource.sourceConflict.value).toBe(false)
    expect(resource.dirty.value).toBe(!useDisk)
    expect(f.conflicts.choices()).toEqual([])
    expect(await f.contexts().model.readText(f.path)).toBe(resource.source.value)
    if (!useDisk) {
      expect(await resource.save()).toBe(true)
      expect(disk.text).toBe('{"mine":true}')
      expect(resource.dirty.value).toBe(false)
    }
    if (mixed) {
      expect(mixed.project.readText).not.toHaveBeenCalled()
      expect(mixed.project.readBytes).not.toHaveBeenCalled()
      expect(mixed.project.writeText).not.toHaveBeenCalled()
      expect(f.documents.controller.project).toBe(mixed.project.owner)
    }
  }
)

it.each(resolutionCases)(
  'resolves original binary conflicts with fresh disk bytes (project: $withProject, use disk: $useDisk)',
  async ({ withProject, useDisk }) => {
    const mixed = withProject ? mixedFixture() : null
    const f = mixed ?? fixture()
    let disk: Uint8Array = new Uint8Array([1])
    const read = vi.fn(async () => disk.slice())
    const write = vi.fn(async (bytes: Uint8Array) => {
      disk = bytes.slice()
    })
    const path = f.files.add({
      id: 'conflicting-image',
      name: 'texture.png',
      path: '/originals/texture.png',
      read,
      write
    })
    const identity = `image:${path}`
    const handle = f.documents.resources.acquire(identity, () => imageResource(path, f.editors()))
    const resource = handle.resource
    try {
      await resource.load(disk)
      await resource.commit(new Uint8Array([2]))
      disk = new Uint8Array([3])
      await expect(resource.save()).rejects.toThrow('Resolve the external file conflict')
      expect(f.conflicts.choices()).toEqual([
        { path, displayPath: '/originals/texture.png', label: 'texture.png' }
      ])
      disk = new Uint8Array([4])
      expect(await f.conflicts.resolve(path, useDisk)).toBe(true)
      expect(write).not.toHaveBeenCalled()
      expect(disk).toEqual(new Uint8Array([4]))
      expect(resource.value.value).toEqual(new Uint8Array([useDisk ? 4 : 2]))
      expect(resource.observedDisk()).toEqual(disk)
      expect(resource.conflict.value).toBe(false)
      expect(resource.dirty.value).toBe(!useDisk)
      expect(f.conflicts.choices()).toEqual([])
      expect(await f.contexts().texture.readBytes(path)).toEqual(resource.value.value)
      if (!useDisk) {
        expect(await resource.save()).toBe(true)
        expect(disk).toEqual(new Uint8Array([2]))
        expect(resource.dirty.value).toBe(false)
      }
      if (mixed) {
        expect(mixed.project.readBytes).not.toHaveBeenCalled()
        expect(mixed.project.writeBytes).not.toHaveBeenCalled()
        expect(f.documents.controller.project).toBe(mixed.project.owner)
      }
    } finally {
      await handle.release()
    }
  }
)

async function conflictedTextFixture() {
  const f = fixture()
  f.documents.open({ path: f.path, content: '{"original":true}', preview: false })
  const resource = f.documents.getResource(f.path)!
  await resource.commit('{"mine":true}')
  expect(await resource.applyExternal('{"otherApp":1}')).toBe('conflict')
  return { ...f, resource }
}

it('retains a newer text edit when the original read for conflict resolution finishes late', async () => {
  const f = await conflictedTextFixture()
  let finish!: (bytes: Uint8Array) => void
  f.read.mockReturnValueOnce(
    new Promise(resolve => {
      finish = resolve
    })
  )
  const resolving = f.conflicts.resolve(f.path, true)
  await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  await f.resource.commit('{"newerMine":true}')
  finish(new TextEncoder().encode('{"newerDisk":true}'))
  expect(await resolving).toBe(false)
  expect(f.resource.source.value).toBe('{"newerMine":true}')
  expect(f.resource.sourceConflict.value).toBe(true)
  expect(f.resource.externalSourceText.value).toBe('{"otherApp":1}')
  expect(f.conflicts.error()).toContain('changed while resolving')
  expect(f.conflicts.busy()).toBe(false)
  expect(f.write).not.toHaveBeenCalled()
})

it.each(['activation reset', 'unmount'] as const)(
  'does not resolve a retired original conflict after %s',
  async retire => {
    const f = await conflictedTextFixture()
    let finish!: (bytes: Uint8Array) => void
    f.read.mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      })
    )
    const resolving = f.conflicts.resolve(f.path, true)
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce())
    if (retire === 'activation reset') f.documents.startProject(null)
    else f.wrapper.unmount()
    finish(new TextEncoder().encode('{"newerDisk":true}'))
    expect(await resolving).toBe(false)
    expect(f.resource.source.value).toBe('{"mine":true}')
    expect(f.resource.sourceConflict.value).toBe(true)
    expect(f.resource.externalSourceText.value).toBe('{"otherApp":1}')
    expect(f.conflicts.error()).toBe(null)
    expect(f.conflicts.busy()).toBe(false)
    expect(f.write).not.toHaveBeenCalled()
  }
)

it('keeps unreadable originals conflicted and allows retrying after access returns', async () => {
  const f = await conflictedTextFixture()
  f.read.mockRejectedValueOnce(new Error('Original file access was denied'))
  expect(await f.conflicts.resolve(f.path, false)).toBe(false)
  expect(f.conflicts.error()).toBe('Original file access was denied')
  expect(f.resource.sourceConflict.value).toBe(true)
  expect(f.resource.dirty.value).toBe(true)
  expect(f.conflicts.busy()).toBe(false)
  expect(await f.conflicts.resolve(f.path, false)).toBe(true)
  expect(f.conflicts.error()).toBe(null)
  expect(f.resource.sourceConflict.value).toBe(false)
  expect(f.resource.dirty.value).toBe(true)
  expect(f.write).not.toHaveBeenCalled()
})

it('does not resolve or report errors for a released resource when its original read finishes', async () => {
  const f = fixture()
  const identity = `image:${f.path}`
  const create = () => imageResource(f.path, f.editors(), false)
  const handle = f.documents.resources.acquire(identity, create)
  await handle.resource.load(new Uint8Array([1]))
  await handle.resource.commit(new Uint8Array([2]))
  await handle.resource.applyExternal(new Uint8Array([3]))
  let finish!: (bytes: Uint8Array) => void
  f.read.mockReturnValueOnce(
    new Promise(resolve => {
      finish = resolve
    })
  )
  const resolving = f.conflicts.resolve(f.path, true)
  await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  handle.release()
  const replacement = f.documents.resources.acquire(identity, create)
  try {
    await replacement.resource.load(new Uint8Array([8]))
    finish(new Uint8Array([9]))
    expect(await resolving).toBe(false)
    expect(replacement.resource.value.value).toEqual(new Uint8Array([8]))
    expect(f.conflicts.error()).toBe(null)
    expect(f.conflicts.busy()).toBe(false)
    expect(f.write).not.toHaveBeenCalled()
  } finally {
    replacement.release()
  }
})

it('resolves an image conflict in the moment it is found', async () => {
  const f = fixture()
  const path = f.files.add({
    id: 'image',
    name: 'texture.png',
    read: async () => new Uint8Array([3]),
    write: vi.fn()
  })
  const handle = f.documents.resources.acquire(`image:${path}`, () =>
    imageResource(path, f.editors())
  )
  const { resource } = handle
  try {
    await resource.load(new Uint8Array([1]))
    await resource.commit(new Uint8Array([2]))
    const applied = resource.applyExternal(new Uint8Array([3]))
    while (!resource.snapshot().conflict) await Promise.resolve()
    expect(await f.conflicts.resolve(path, true)).toBe(true)
    expect(await applied).toBe('conflict')
    expect(resource.snapshot().value).toEqual(new Uint8Array([3]))
  } finally {
    await handle.release()
  }
})

it.each([false, true])(
  'can save an original that was deleted again (use disk: %s)',
  async useDisk => {
    const f = fixture()
    const { resource, disk } = openExternalText(f)
    await resource.commit('{"mine":true}')
    f.read.mockRejectedValue(new DOMException('Gone', 'NotFoundError'))
    expect(await resource.save()).toBe(false)
    expect(resource.snapshot()).toMatchObject({ sourceConflict: true, externalSourceText: null })
    expect(await f.conflicts.resolve(f.path, useDisk)).toBe(!useDisk)
    expect(f.conflicts.error()).toBe(
      useDisk ? 'The file was deleted. Keep your version to create it again.' : null
    )
    expect(await resource.save().catch(() => false)).toBe(!useDisk)
    expect(disk.text).toBe(useDisk ? '{"original":true}' : '{"mine":true}')
    expect(resource.snapshot()).toMatchObject({ source: '{"mine":true}', dirty: useDisk })
  }
)

it('keeps a read-only tab protected after a folder move without locking another workspace', async () => {
  const first = fixture().documents
  const second = fixture().documents
  const path = 'folder/readme.txt'
  const { tab, active } = first.open({ path, content: 'first', readonly: true })
  first.tabHost.configureRegistry(createEditorDefinitionRegistry())
  first.tabHost.acquire(tab)
  const write = vi.fn(async () => {})
  await expect(first.controller.write(path, write)).rejects.toThrow('read only')
  first.remapPath('folder', 'moved')
  await expect(first.controller.write('moved/readme.txt', write)).rejects.toThrow('read only')
  await first.controller.write(path, write)
  await second.controller.write('moved/readme.txt', write)
  expect(write).toHaveBeenCalledTimes(2)
  expect(active.document.canEdit()).toBe(false)
})

it('indexes the encoded revision itself and isolates mutable readers and preview events', async () => {
  const f = mixedFixture()
  const path = 'RP/a.png'
  const image = imageResource(path, f.editors())
  const { sources } = f.documents.controller
  const indexed = vi.spyOn(sources, 'setRevision')
  const stop = f.contexts().model.subscribeAssetChanges!(change => {
    if (change.content instanceof Uint8Array) change.content.fill(0)
  })
  try {
    await image.load(new Uint8Array([1]))
    await image.commit(new Uint8Array([2]))
    expect(indexed.mock.calls[0]?.[1]).toBe(image.snapshot().bytes)
    const result = await f.editors().readBytes(path)
    expect([...result]).toEqual([2])
    result.fill(0)
    expect(image.snapshot().bytes).toEqual(new Uint8Array([2]))
    expect(sources.capture()[0]?.bytes).toEqual(new Uint8Array([2]))
  } finally {
    stop()
    image.dispose()
  }
})
