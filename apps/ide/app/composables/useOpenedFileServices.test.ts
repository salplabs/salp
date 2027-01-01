import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createProjectLifetime } from '~/utils/projectOperation'
import { createMemo, createSignal, flush } from '@solidjs/signals'
import { mountOwner } from '../../test/owner'

import { afterEach, expect, it, vi } from 'vitest'
import { createIdeDocuments } from './useIdeDocuments'
import { useOpenedFileAccess, type OpenedFileAccess } from './useOpenedFileAccess'
import { useOpenedFileServices } from './useOpenedFileServices'
import { createOpenedFileStore } from '~/utils/openedFiles'
import type {
  ModelPreviewContext,
  ParticlePreviewContext,
  ImageEditContext
} from '~/shared/preview/previewContext'
import { createProjectBinaryResource } from '~/workbench/resources/binaryResource'
import {
  createProjectDocumentResource,
  type ProjectResourceServices
} from '~/workbench/resources/editorResources'

vi.mock('@salplabs/ide-runtime/browser', async original => ({
  ...(await original<typeof import('@salplabs/ide-runtime/browser')>()),
  parseJsonc: async (source: string) => JSON.parse(source),
  parseTextureSet: async () => ({})
}))

const fixtures: Array<{
  wrapper: { unmount(): void }
  documents: ReturnType<typeof createIdeDocuments>
}> = []
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    f.wrapper.unmount()
    await f.documents.dispose()
  }
  vi.unstubAllGlobals()
})

function fixture(
  contexts?: Omit<Parameters<typeof useOpenedFileServices>[3], 'lifetime'>,
  project: OpenedProject | null = null
) {
  const documents = createIdeDocuments()
  if (project) documents.startProject(project)
  flush()
  const lifetime = createProjectLifetime(createTestProjectWorkspace(null), documents)
  const none = () => null
  const files = createOpenedFileStore()
  const read = vi.fn<() => Promise<Uint8Array>>(async () =>
    new TextEncoder().encode('{"disk":true}')
  )
  const write = vi.fn<(bytes: Uint8Array) => Promise<void>>(async () => {})
  const path = files.add({ id: 'external', name: 'custom.json', read, write })
  let services!: OpenedFileAccess & ReturnType<typeof useOpenedFileServices>
  const wrapper = mountOwner(() => {
    const access = useOpenedFileAccess(files, documents)
    services = {
      ...access,
      ...useOpenedFileServices(files, documents, access, {
        lifetime,
        ...(contexts ?? { model: none, image: none, particle: none, resources: none })
      })
    }
  })
  const result = { documents, files, path, read, write, services, wrapper }
  fixtures.push(result)
  return result
}

it('reads canonical text and binary overlays through every standalone editor context', async () => {
  const f = fixture()
  expect(await f.services.model().readText(f.path)).toBe('{"disk":true}')
  f.documents.open({ path: f.path, content: '{"live":true}', preview: false })
  const live = f.documents.getResource(f.path)!
  await live.commit('{"unsaved":true}')
  expect(await f.services.model().readText(f.path)).toBe('{"unsaved":true}')
  expect(await f.services.particle().readText(f.path)).toBe('{"unsaved":true}')
  expect(await f.services.resources().readText!(f.path)).toBe('{"unsaved":true}')
  const bytes = new Uint8Array([1, 2, 3])
  f.documents.controller.sources.set(f.path, bytes)
  expect(await f.services.image().readBytes(f.path)).toEqual(bytes)
  expect(await f.services.particle().readBytes(f.path)).toEqual(bytes)
  expect(await f.services.model().listFiles!()).toEqual([f.path])
  expect(f.services.resources().authoredProject?.fs).toBe(f.files.owner.fs)
})

it('releases preview assets on activation replacement and component unmount', async () => {
  const f = fixture()
  const old = f.services.model().assetStore!
  const disposeOld = vi.spyOn(old, 'dispose')
  const clearing = f.documents.disposeActivation()
  // Retirement is a command invariant, with no native-effect settlement gap.
  expect(disposeOld).toHaveBeenCalledOnce()
  await clearing
  const current = f.services.model().assetStore!
  expect(current).not.toBe(old)
  expect(f.services.particle().assetStore).toBe(current)
  expect(f.services.image().assetStore).toBe(current)
  const disposeCurrent = vi.spyOn(current, 'dispose')
  f.wrapper.unmount()
  expect(disposeCurrent).toHaveBeenCalledOnce()
})

it('rejects reads and listings through a retired standalone context', async () => {
  const f = fixture()
  const old = f.services.model()
  await f.documents.disposeActivation()
  f.documents.open({ path: f.path, content: '{"nextActivation":true}', preview: false })
  await expect(old.readText(f.path)).rejects.toThrow()
  await expect(old.readBytes(f.path)).rejects.toThrow()
  await expect(old.listFiles!()).rejects.toThrow()
  expect(await f.services.model().readText(f.path)).toBe('{"nextActivation":true}')
})

it('rejects an original byte read if its document activation closes while awaiting storage', async () => {
  const f = fixture()
  let finish!: (bytes: Uint8Array) => void
  f.read.mockReturnValueOnce(
    new Promise(resolve => {
      finish = resolve
    })
  )
  const reading = f.services.image().readBytes(f.path)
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
  f.services.publishBinaryOverlay(f.path, bytes, true)
  bytes[0] = 99
  expect(await f.services.image().readBytes(f.path)).toEqual(new Uint8Array([1, 2]))
  expect(sources.capture()).toEqual([
    { path: f.path, kind: 'binary-overlay', bytes: new Uint8Array([1, 2]) }
  ])
  const source = '{"name":"日本語"}'
  await f.services.resources().publishOverlay!(f.path, source, true)
  expect(sources.getBytes(f.path)).toEqual(new TextEncoder().encode(source))
  expect(changed).toHaveBeenCalledTimes(2)
  expect(() => f.services.publishBinaryOverlay('unopened.png', new Uint8Array([3]), true)).toThrow(
    'File is not open'
  )
  stop()
})

it('saves the captured bytes to the original host and cleans only that saved source', async () => {
  const f = fixture()
  const bytes = new Uint8Array([1, 2])
  f.services.publishBinaryOverlay(f.path, bytes, true)
  const saving = f.services.resources().saveBytes!({ path: f.path }, bytes)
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
  f.services.publishBinaryOverlay(f.path, new Uint8Array([1]), true)
  const saving = f.services.saveBytes({ path: f.path }, new Uint8Array([1]))
  await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce())
  f.services.publishBinaryOverlay(f.path, new Uint8Array([2]), true)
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
  f.services.publishBinaryOverlay(f.path, new Uint8Array([1]), true)
  const first = f.services.saveBytes({ path: f.path }, new Uint8Array([1]))
  f.services.publishBinaryOverlay(f.path, new Uint8Array([2]), true)
  const second = f.services.saveBytes({ path: f.path }, new Uint8Array([2]))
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
  f.services.publishBinaryOverlay(f.path, new Uint8Array([1]), true)
  await expect(f.services.saveBytes({ path: f.path }, new Uint8Array([1]))).rejects.toBe(denied)
  expect(f.documents.controller.sources.capture()).toEqual([
    { path: f.path, kind: 'binary-overlay', bytes: new Uint8Array([1]) }
  ])
})

it('rejects publication and saving through resource services from a retired activation', async () => {
  const f = fixture()
  const old = f.services.resources()
  await f.documents.disposeActivation()
  expect(() => old.publishBinaryOverlay!(f.path, new Uint8Array([1]), true)).toThrow('stale')
  expect(() => old.publishOverlay!(f.path, '{}', true)).toThrow('stale')
  await expect(old.saveBytes!({ path: f.path }, new Uint8Array([1]))).rejects.toThrow('stale')
  expect(f.write).not.toHaveBeenCalled()
  expect(f.documents.controller.sources.capture()).toEqual([])
})

it.each([false, true])(
  'preserves an admitted original save after activation replacement without cleaning newer sources (failure: %s)',
  async fails => {
    const f = fixture()
    const disk = Promise.withResolvers<void>()
    f.write.mockReturnValueOnce(disk.promise)
    f.services.publishBinaryOverlay(f.path, new Uint8Array([1]), true)
    let settled = false
    const failure = new Error('Original storage disconnected')
    const saving = f.services.saveBytes({ path: f.path }, new Uint8Array([1]))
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
    const queued = f.services.saveBytes({ path: f.path }, new Uint8Array([3]))
    const queuedResult = expect(queued).rejects.toThrow('stale')
    f.documents.startProject(null)
    flush()
    f.services.publishBinaryOverlay(f.path, new Uint8Array([2]), true)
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

function mixedFixture() {
  const readText = vi.fn(async (_path: string) => '{"project":true}')
  const readBytes = vi.fn(async (_path: string) => new Uint8Array([8, 9]))
  const readExternalText = vi.fn(async (_path: string) => '{"projectDisk":true}')
  const readExternalBytes = vi.fn(async (_path: string) => new Uint8Array([8, 8]))
  const saveText = vi.fn(async (_path: string, _source: string) => {})
  const saveBytes = vi.fn(async (_path: string, _bytes: Uint8Array) => {})
  const publishBinaryOverlay = vi.fn()
  const publishOverlay = vi.fn()
  const subscribeBytes = vi.fn(() => vi.fn())
  const subscribeProjectChanges = vi.fn(() => vi.fn())
  const listFiles = vi.fn(async () => ['RP/models/project.geo.json', 'RP/textures/project.png'])
  const requestLightningCacheData = vi.fn(async () => ({ identifier: ['demo:project'] }))
  const requestLightningFind = vi.fn(async () => ['RP/models/project.geo.json'])
  const requestLightningFindMultiple = vi.fn(async () => ['RP/models/project.geo.json'])
  const requestFeatureGroup = vi.fn(async () => ({ seedIdentifier: 'demo:project' }))
  const projectAssets = { seedKind: 'geometry', seedIdentifiers: ['demo:project'], owners: [] }
  const requestModelAssets = vi.fn(async () => projectAssets)
  const owner = { id: 'project', fs: { readText, readBytes } } as unknown as OpenedProject
  const [revision] = createSignal(7)
  const [indexReady] = createSignal(true)
  const [indexError] = createSignal<string | null>(null)
  const paletteStore = { id: 'project-palettes' } as never
  const common = {
    readText,
    readBytes,
    parseJsonc: async (source: string) => JSON.parse(source),
    listFiles,
    revision
  }
  const model = createMemo<ModelPreviewContext>(() => ({
    ...common,
    indexReady,
    indexError,
    requestLightningCacheData,
    requestLightningFind,
    requestLightningFindMultiple,
    requestFeatureGroup,
    requestModelAssets
  }))
  const image = createMemo<ImageEditContext>(() => ({
    ...common,
    paletteStore,
    requestLightningFind
  }))
  const particle = createMemo<ParticlePreviewContext>(() => ({
    ...common,
    requestLightningCacheData,
    writeBytes: saveBytes
  }))
  const resources = createMemo<ProjectResourceServices>(() => ({
    ...common,
    authoredProject: owner,
    readExternalText,
    readExternalBytes,
    publishOverlay,
    publishBinaryOverlay,
    subscribeBytes,
    subscribeProjectChanges
  }))
  const f = fixture({ model, image, particle, resources }, owner)
  return {
    ...f,
    project: {
      owner,
      revision,
      indexReady,
      indexError,
      paletteStore,
      readText,
      readBytes,
      saveBytes,
      readExternalText,
      readExternalBytes,
      saveText,
      publishOverlay,
      publishBinaryOverlay,
      subscribeBytes,
      subscribeProjectChanges,
      requestLightningCacheData,
      requestLightningFind,
      requestLightningFindMultiple,
      requestFeatureGroup,
      requestModelAssets,
      projectAssets
    }
  }
}

it('reads external geometry and text alongside a project without changing its authored identity', async () => {
  const f = mixedFixture()
  const controller = f.documents.controller
  const context = f.services.resources()
  expect(context.authoredProject).toBe(f.project.owner)
  expect(f.documents.controller.project).toBe(context.authoredProject)
  expect(await f.services.model().readText(f.path)).toBe('{"disk":true}')
  expect((await f.services.model().assetStore!.readAssetJson(f.path)).source).toEqual({
    disk: true
  })
  f.read.mockResolvedValue(new TextEncoder().encode('{"minecraft:geometry":[]}'))
  f.documents.resources.bindServices({
    readExternalText: f.files.readText,
    saveText: f.services.saveText,
    publishOverlay: f.services.publishOverlay
  })
  f.documents.open({ path: f.path, content: '{"minecraft:geometry":[]}', preview: false })
  const geometry = f.documents.getResource(f.path)!
  const editedGeometry = '{"minecraft:geometry":[{"description":{}}]}'
  await geometry.commit(editedGeometry)
  expect(await f.services.model().assetStore!.readAssetText(f.path)).toBe(editedGeometry)
  expect(await geometry.save()).toBe(true)
  expect(geometry.dirty.value).toBe(false)
  expect(f.write).toHaveBeenCalledExactlyOnceWith(new TextEncoder().encode(editedGeometry))
  expect(f.project.saveBytes).not.toHaveBeenCalled()
  expect(f.project.readText).not.toHaveBeenCalled()
  expect(await f.services.resources().readText!('RP/models/project.geo.json')).toBe(
    '{"project":true}'
  )
  expect(f.project.readText).toHaveBeenCalledExactlyOnceWith('RP/models/project.geo.json')
  const extra = f.files.add({
    id: 'external-notes',
    name: 'notes.txt',
    read: async () => new TextEncoder().encode('notes'),
    write: vi.fn()
  })
  expect(await f.services.resources().readText!(extra)).toBe('notes')
  expect(f.services.resources()).toBe(context)
  expect(f.documents.controller).toBe(controller)
  expect(controller.project).toBe(f.project.owner)
})

it('preserves project indexes and palettes while path-scoped external queries stay outside the index', async () => {
  const f = mixedFixture()
  const model = f.services.model()
  expect(model.indexReady).toBe(f.project.indexReady)
  expect(model.indexError).toBe(f.project.indexError)
  expect(model.revision).toBe(f.project.revision)
  expect(f.services.image().paletteStore).toBe(f.project.paletteStore)
  const params = {
    fileType: 'geometry',
    cacheKey: 'identifier',
    matches: ['demo:project'],
    path: 'RP/models/project.geo.json'
  }
  expect(await model.requestLightningCacheData(params)).toEqual({ identifier: ['demo:project'] })
  expect(await model.requestLightningFind(params)).toEqual(['RP/models/project.geo.json'])
  expect(
    await model.requestLightningFindMultiple({
      fileTypes: ['geometry'],
      cacheKey: params.cacheKey,
      matches: params.matches
    })
  ).toEqual(['RP/models/project.geo.json'])
  expect(await model.requestFeatureGroup!(params.path)).toEqual({ seedIdentifier: 'demo:project' })
  expect(await model.requestLightningCacheData({ ...params, path: f.path })).toEqual({})
  expect(await model.requestFeatureGroup!(f.path)).toEqual({})
  expect(await model.requestModelAssets(params.path)).toEqual(f.project.projectAssets)
  expect(await model.requestModelAssets(f.path)).toEqual({ seedIdentifiers: [], owners: [] })
  expect(f.project.requestModelAssets).toHaveBeenCalledOnce()
  expect(f.project.requestLightningCacheData).toHaveBeenCalledOnce()
  expect(f.project.requestLightningFind).toHaveBeenCalledOnce()
  expect(f.project.requestLightningFindMultiple).toHaveBeenCalledOnce()
  expect(f.project.requestFeatureGroup).toHaveBeenCalledOnce()
  expect(await model.listFiles!()).toEqual([
    'RP/models/project.geo.json',
    'RP/textures/project.png',
    f.path
  ])
})

it('exposes all model lookup ports without an open project', async () => {
  const f = fixture()
  const model = f.services.model()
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
  expect(await model.requestFeatureGroup!(f.path)).toEqual({})
  expect(await model.requestModelAssets(f.path)).toEqual({ seedIdentifiers: [], owners: [] })
})

it('routes PNG bytes, overlays and saves to the original host while project assets retain their ports', async () => {
  const f = mixedFixture()
  const read = vi.fn(async () => new Uint8Array([1, 2, 3]))
  const write = vi.fn(async (_bytes: Uint8Array) => {})
  const path = f.files.add({ id: 'external-png', name: 'original.png', read, write })
  expect(await f.services.image().readBytes(path)).toEqual(new Uint8Array([1, 2, 3]))
  expect(f.project.readBytes).not.toHaveBeenCalled()
  const bytesChanged = vi.fn()
  const stop = f.services.resources().subscribeBytes!(path, bytesChanged)
  f.services.resources().publishBinaryOverlay!(path, new Uint8Array([4, 5]), true)
  expect(bytesChanged).not.toHaveBeenCalled()
  expect(await f.services.image().readBytes(path)).toEqual(new Uint8Array([4, 5]))
  await f.services.resources().saveBytes!({ path }, new Uint8Array([4, 5]))
  expect(write).toHaveBeenCalledExactlyOnceWith(new Uint8Array([4, 5]))
  expect(f.project.saveBytes).not.toHaveBeenCalled()
  expect(f.project.publishBinaryOverlay).not.toHaveBeenCalled()
  const projectPath = 'RP/textures/project.png'
  expect(await f.services.image().readBytes(projectPath)).toEqual(new Uint8Array([8, 9]))
  f.services.resources().publishBinaryOverlay!(projectPath, new Uint8Array([8]), true)
  expect(f.project.publishBinaryOverlay).toHaveBeenCalledExactlyOnceWith(
    projectPath,
    new Uint8Array([8]),
    true
  )
  const stopProject = f.services.resources().subscribeBytes!(projectPath, vi.fn())
  expect(f.project.subscribeBytes).toHaveBeenCalledOnce()
  stop()
  stopProject()
})

it('does not probe the project filesystem for missing siblings of external files', async () => {
  const f = mixedFixture()
  const missing = f.path.replace('custom.json', 'custom.texture_set.json')
  await expect(f.services.model().readText(missing)).rejects.toThrow('File is not open')
  await expect(f.services.image().readBytes(missing)).rejects.toThrow('File is not open')
  await expect(f.services.model().assetStore!.readAssetText(missing)).rejects.toThrow(
    'File is not open'
  )
  expect(f.project.readText).not.toHaveBeenCalled()
  expect(f.project.readBytes).not.toHaveBeenCalled()
})

it('keeps external save ports captured by mixed contexts within their original activation', async () => {
  const f = mixedFixture()
  const resources = f.services.resources()
  const particle = f.services.particle()
  await f.documents.disposeActivation()
  await expect(resources.saveBytes!({ path: f.path }, new Uint8Array([1]))).rejects.toThrow('stale')
  await expect(particle.writeBytes!(f.path, new Uint8Array([1]))).rejects.toThrow('stale')
  await expect(resources.readText!(f.path)).rejects.toThrow('stale')
  expect(f.write).not.toHaveBeenCalled()
  expect(f.project.saveBytes).not.toHaveBeenCalled()
})

function imageResource(path: string, services: ProjectResourceServices, compareBytes = true) {
  return createProjectBinaryResource<Uint8Array>({
    identity: `image:${path}`,
    path,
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
  const image = imageResource(path, f.services.resources())
  try {
    await image.load(disk)
    await image.commit(new Uint8Array([3, 4]))
    expect(image.dirty.value).toBe(true)
    expect(await f.services.image().readBytes(path)).toEqual(new Uint8Array([3, 4]))
    expect(await image.save()).toBe(true)
    expect(image.dirty.value).toBe(false)
    expect(write).toHaveBeenCalledExactlyOnceWith(new Uint8Array([3, 4]))
    await image.commit(new Uint8Array([5, 6]))
    expect(await image.revert()).toBe(true)
    expect(image.value.value).toEqual(new Uint8Array([3, 4]))
    expect(image.dirty.value).toBe(false)
    expect(await f.services.image().readBytes(path)).toEqual(new Uint8Array([3, 4]))
    expect(f.project.readBytes).not.toHaveBeenCalled()
    expect(f.project.saveBytes).not.toHaveBeenCalled()
    expect(f.project.readExternalBytes).not.toHaveBeenCalled()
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
    path: f.path,
    initialSource: disk,
    services: f.services.resources()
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
    expect(f.project.saveText).not.toHaveBeenCalled()
    expect(f.project.saveBytes).not.toHaveBeenCalled()
    expect(f.project.readExternalText).not.toHaveBeenCalled()
    expect(f.project.publishOverlay).not.toHaveBeenCalled()
    expect(f.documents.controller.project).toBe(f.project.owner)
  } finally {
    text.dispose()
  }
})

it('keeps original project reads on their project resource ports', async () => {
  const f = mixedFixture()
  const resources = f.services.resources()
  expect(await resources.readExternalText!('RP/entity/project.json')).toBe('{"projectDisk":true}')
  expect(await resources.readExternalBytes!('RP/textures/project.png')).toEqual(
    new Uint8Array([8, 8])
  )
  expect(f.project.readExternalText).toHaveBeenCalledExactlyOnceWith('RP/entity/project.json')
  expect(f.project.readExternalBytes).toHaveBeenCalledExactlyOnceWith('RP/textures/project.png')
  expect(f.read).not.toHaveBeenCalled()
  expect(f.write).not.toHaveBeenCalled()
  await f.documents.disposeActivation()
  await expect(resources.readExternalText!('RP/entity/project.json')).rejects.toThrow('stale')
  expect(f.project.readExternalText).toHaveBeenCalledOnce()
})

function openExternalText(f: ReturnType<typeof fixture>) {
  const disk = { text: '{"original":true}' }
  f.read.mockImplementation(async () => new TextEncoder().encode(disk.text))
  f.write.mockImplementation(async bytes => {
    disk.text = new TextDecoder().decode(bytes)
  })
  const services = f.services.resources()
  f.documents.resources.bindServices({
    readExternalText: services.readExternalText,
    saveText: services.saveText,
    publishOverlay: services.publishOverlay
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
  const saving = f.services.saveText(resource, resource.source.value)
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
    const resource = imageResource(path, f.services.resources())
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
    expect(f.services.conflicts.choices()).toEqual([
      { path: f.path, displayPath: 'custom.json', label: 'custom.json' }
    ])
    // The resolution must use today's original, not the snapshot from the failed save.
    disk.text = '{"otherApp":2}'
    expect(await f.services.conflicts.resolve(f.path, useDisk)).toBe(true)
    expect(f.write).not.toHaveBeenCalled()
    expect(disk.text).toBe('{"otherApp":2}')
    expect(resource.source.value).toBe(useDisk ? disk.text : '{"mine":true}')
    expect(resource.observedDisk()).toBe(disk.text)
    expect(resource.sourceConflict.value).toBe(false)
    expect(resource.dirty.value).toBe(!useDisk)
    expect(f.services.conflicts.choices()).toEqual([])
    expect(await f.services.model().readText(f.path)).toBe(resource.source.value)
    if (!useDisk) {
      expect(await resource.save()).toBe(true)
      expect(disk.text).toBe('{"mine":true}')
      expect(resource.dirty.value).toBe(false)
    }
    if (mixed) {
      expect(mixed.project.readExternalText).not.toHaveBeenCalled()
      expect(mixed.project.readExternalBytes).not.toHaveBeenCalled()
      expect(mixed.project.saveText).not.toHaveBeenCalled()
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
    const handle = f.documents.resources.acquire(identity, () =>
      imageResource(path, f.services.resources())
    )
    const resource = handle.resource
    try {
      await resource.load(disk)
      await resource.commit(new Uint8Array([2]))
      disk = new Uint8Array([3])
      await expect(resource.save()).rejects.toThrow('Resolve the external file conflict')
      expect(f.services.conflicts.choices()).toEqual([
        { path, displayPath: '/originals/texture.png', label: 'texture.png' }
      ])
      disk = new Uint8Array([4])
      expect(await f.services.conflicts.resolve(path, useDisk)).toBe(true)
      expect(write).not.toHaveBeenCalled()
      expect(disk).toEqual(new Uint8Array([4]))
      expect(resource.value.value).toEqual(new Uint8Array([useDisk ? 4 : 2]))
      expect(resource.observedDisk()).toEqual(disk)
      expect(resource.conflict.value).toBe(false)
      expect(resource.dirty.value).toBe(!useDisk)
      expect(f.services.conflicts.choices()).toEqual([])
      expect(await f.services.image().readBytes(path)).toEqual(resource.value.value)
      if (!useDisk) {
        expect(await resource.save()).toBe(true)
        expect(disk).toEqual(new Uint8Array([2]))
        expect(resource.dirty.value).toBe(false)
      }
      if (mixed) {
        expect(mixed.project.readExternalBytes).not.toHaveBeenCalled()
        expect(mixed.project.saveBytes).not.toHaveBeenCalled()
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
  const resolving = f.services.conflicts.resolve(f.path, true)
  await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  await f.resource.commit('{"newerMine":true}')
  finish(new TextEncoder().encode('{"newerDisk":true}'))
  expect(await resolving).toBe(false)
  expect(f.resource.source.value).toBe('{"newerMine":true}')
  expect(f.resource.sourceConflict.value).toBe(true)
  expect(f.resource.externalSourceText.value).toBe('{"otherApp":1}')
  expect(f.services.conflicts.error()).toContain('changed while resolving')
  expect(f.services.conflicts.busy()).toBe(false)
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
    const resolving = f.services.conflicts.resolve(f.path, true)
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce())
    if (retire === 'activation reset') f.documents.startProject(null)
    else f.wrapper.unmount()
    finish(new TextEncoder().encode('{"newerDisk":true}'))
    expect(await resolving).toBe(false)
    expect(f.resource.source.value).toBe('{"mine":true}')
    expect(f.resource.sourceConflict.value).toBe(true)
    expect(f.resource.externalSourceText.value).toBe('{"otherApp":1}')
    expect(f.services.conflicts.error()).toBe(null)
    expect(f.services.conflicts.busy()).toBe(false)
    expect(f.write).not.toHaveBeenCalled()
  }
)

it('keeps unreadable originals conflicted and allows retrying after access returns', async () => {
  const f = await conflictedTextFixture()
  f.read.mockRejectedValueOnce(new Error('Original file access was denied'))
  expect(await f.services.conflicts.resolve(f.path, false)).toBe(false)
  expect(f.services.conflicts.error()).toBe('Original file access was denied')
  expect(f.resource.sourceConflict.value).toBe(true)
  expect(f.resource.dirty.value).toBe(true)
  expect(f.services.conflicts.busy()).toBe(false)
  expect(await f.services.conflicts.resolve(f.path, false)).toBe(true)
  expect(f.services.conflicts.error()).toBe(null)
  expect(f.resource.sourceConflict.value).toBe(false)
  expect(f.resource.dirty.value).toBe(true)
  expect(f.write).not.toHaveBeenCalled()
})

it('does not resolve or report errors for a released resource when its original read finishes', async () => {
  const f = fixture()
  const identity = `image:${f.path}`
  const create = () => imageResource(f.path, f.services.resources(), false)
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
  const resolving = f.services.conflicts.resolve(f.path, true)
  await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce())
  handle.release()
  const replacement = f.documents.resources.acquire(identity, create)
  try {
    await replacement.resource.load(new Uint8Array([8]))
    finish(new Uint8Array([9]))
    expect(await resolving).toBe(false)
    expect(replacement.resource.value.value).toEqual(new Uint8Array([8]))
    expect(f.services.conflicts.error()).toBe(null)
    expect(f.services.conflicts.busy()).toBe(false)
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
    imageResource(path, f.services.resources())
  )
  const { resource } = handle
  try {
    await resource.load(new Uint8Array([1]))
    await resource.commit(new Uint8Array([2]))
    const applied = resource.applyExternal(new Uint8Array([3]))
    while (!resource.snapshot().conflict) await Promise.resolve()
    expect(await f.services.conflicts.resolve(path, true)).toBe(true)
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
    expect(await f.services.conflicts.resolve(f.path, useDisk)).toBe(!useDisk)
    expect(f.services.conflicts.error()).toBe(
      useDisk ? 'The file was deleted. Keep your version to create it again.' : null
    )
    expect(await resource.save().catch(() => false)).toBe(!useDisk)
    expect(disk.text).toBe(useDisk ? '{"original":true}' : '{"mine":true}')
    expect(resource.snapshot()).toMatchObject({ source: '{"mine":true}', dirty: useDisk })
  }
)
