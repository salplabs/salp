import { editorCatalog } from '../../test/editors'
import { provideProjectEditors } from '../../test/projectEditors'
import { whenSettled } from '~/shared/settled'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createSignal, flush } from '@solidjs/signals'
import { trackLifetimes } from '../../test/lifetimes'
import { createWorkspaceDocuments } from '../../test/workspace'
import { noFeatureVisual } from '~/workbench/preview/previewContext'
import { createOpenedFileStore } from './openedFiles'
import { captureProjectOperation } from '~/project/projectOperation'

import { describe, expect, it, vi } from 'vitest'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'

vi.mock('@salplabs/ide-runtime/browser/shell', async importOriginal => ({
  ...(await importOriginal<object>()),
  formatSource: (await import('../../test/formatSource')).formatSource
}))

const newLifetime = trackLifetimes('reverse')
function owned<T>(setup: () => T): T {
  return newLifetime().run(setup)
}

const requests = vi.hoisted(() => ({
  discover: vi.fn(async () => ['new.json']),
  blocks: vi.fn(),
  groups: vi.fn(
    async () =>
      [
        { seedPath: 'BP/entities/demo.json', seedIdentifier: 'demo:entity', members: [] }
      ] as import('@salplabs/ide-runtime/protocol').FeatureGroup[]
  ),
  cache: vi.fn(async (..._args: unknown[]) => ({ identifier: ['geometry.test'] })),
  find: vi.fn(async (..._args: unknown[]) => ['RP/textures/test.png']),
  findMultiple: vi.fn(async () => ['RP/entity/test.json']),
  assets: vi.fn(async (..._args: unknown[]) => ({ seedIdentifiers: ['demo:seed'], owners: [] })),
  visual: vi.fn(async (..._args: unknown[]) => ({ item: null, block: null })),
  group: vi.fn(async (..._args: unknown[]) => ({ seedIdentifier: 'demo:seed', members: [] }))
}))
vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@salplabs/ide-runtime/browser')>()),
  discoverProjectFiles: requests.discover,
  requestFeatureGroups: requests.groups,
  requestBlockTextures: requests.blocks,
  requestLightningCacheData: requests.cache,
  requestLightningFind: requests.find,
  requestLightningFindMultiple: requests.findMultiple,
  requestModelAssets: requests.assets,
  requestFeatureVisual: requests.visual,
  requestFeatureGroup: requests.group
}))

function project(id: string) {
  return {
    id,
    session: {},
    fs: {
      readText: vi.fn(async () => '{}'),
      exists: vi.fn(async () => true),
      createDirectory: vi.fn(async (): Promise<void> => {}),
      writeText: vi.fn(async (): Promise<void> => {}),
      readBytes: vi.fn(async () => new Uint8Array()),
      writeBytes: vi.fn(async (): Promise<void> => {})
    }
  }
}

function previewServices<T>(
  workspace: ReturnType<typeof createTestProjectWorkspace<T>>,
  {
    indexed = false,
    ...options
  }: Omit<Parameters<typeof provideProjectEditors>[0] & {}, 'workspace'> & {
    indexed?: boolean
  } = {}
) {
  const connection = indexed ? {} : null
  return owned(() =>
    provideProjectEditors({
      workspace: workspace as never,
      languageService: { connection: () => connection, indexReady: () => indexed },
      ...options
    })
  )
}

function indexedPreview(opened: ReturnType<typeof project>) {
  const workspace = createTestProjectWorkspace(opened)
  const documents = createWorkspaceDocuments()
  const [connection, setConnection] = createSignal<unknown>({})
  const [indexReady, setIndexReady] = createSignal(true)
  const [indexRevision, setIndexRevision] = createSignal(0)
  const languageService = {
    connection,
    setConnection,
    indexReady,
    setIndexReady,
    indexRevision,
    setIndexRevision
  }
  const services = owned(() =>
    provideProjectEditors({
      workspace: workspace as never,
      documents,
      languageService
    })
  )
  return { workspace, documents, languageService, services }
}
describe('usePreviewServices', () => {
  it('keeps the refreshed file list when an earlier discovery fails', async () => {
    const services = previewServices(createTestProjectWorkspace(project('refresh')))
    requests.discover.mockClear().mockRejectedValueOnce(new Error('old discovery'))
    const previous = services.editors().listFiles()
    services.publisher.markProjectIndexDirty()
    const refreshed = services.editors().listFiles()
    await expect(previous).rejects.toThrow('old discovery')
    expect(await refreshed).toEqual(['new.json'])
    expect(await services.editors().listFiles()).toEqual(['new.json'])
    expect(requests.discover).toHaveBeenCalledTimes(2)
  })

  it('makes local IO available during indexing and keeps contexts stable when LSP attaches', async () => {
    const opened = project('cold')
    const workspace = createTestProjectWorkspace(opened)
    const [connection, setConnection] = createSignal<unknown>(null)
    const [indexReady, setIndexReady] = createSignal(false)
    const [indexRevision, setIndexRevision] = createSignal(0)
    const languageService = {
      connection,
      setConnection,
      indexReady,
      setIndexReady,
      indexRevision,
      setIndexRevision
    }
    const services = owned(() =>
      provideProjectEditors({
        workspace: workspace as never,
        documents: createWorkspaceDocuments(),
        languageService
      })
    )
    const model = services.contexts().model
    const particle = services.contexts().particle
    const image = services.contexts().texture
    const store = services.contexts().model.assetStore
    expect(model).toBeTruthy()
    expect(particle).toBeTruthy()
    expect(store).toBeTruthy()
    await expect(model.readText('RP/models/test.geo.json')).resolves.toBe('{}')
    await expect(particle.readBytes('RP/textures/test.png')).resolves.toEqual(new Uint8Array())
    const params = { fileType: 'geometry', path: 'RP/models/test.geo.json' }
    const pending = { ready: new Promise(() => {}) }
    languageService.setConnection(() => pending)
    // Never wait on the transport's unresolved seed promise for local loading:
    // until the index is ready the release answers alone, without a session.
    const { vanillaQueries } = await import('@salplabs/ide-runtime/browser')
    await model.requestLightningCacheData(params)
    expect(requests.cache).toHaveBeenLastCalledWith(vanillaQueries, {
      ...params,
      vanilla: null
    })
    await model.requestLightningFind({
      fileType: 'clientEntity',
      cacheKey: 'identifier',
      matches: ['test']
    })
    expect(requests.find.mock.lastCall?.[0]).toBe(vanillaQueries)
    expect(services.contexts().model).toBe(model)
    expect(services.contexts().particle).toBe(particle)
    expect(services.contexts().texture).toBe(image)
    expect(services.contexts().model.assetStore).toBe(store)

    languageService.setIndexReady(() => true)
    languageService.setIndexRevision(previous => previous + 1)
    await whenSettled()
    await expect(model.requestLightningCacheData(params)).resolves.toEqual({
      identifier: ['geometry.test']
    })
    expect(requests.cache.mock.lastCall?.[0]).toBe(pending)
    expect(model.revision?.()).toBe(1)
    expect(services.contexts().model).toBe(model)
    workspace.select(() => project('next'))
    await expect(model.requestLightningCacheData(params)).rejects.toThrow('stale')
    expect(services.contexts().model).not.toBe(model)
  })

  it('changes every preview revision on a vanilla release switch, keeping the contexts', async () => {
    const languageService = {
      connection: () => null,
      indexReady: () => true,
      indexRevision: createSignal(3)[0]
    }
    const services = owned(() =>
      provideProjectEditors({
        workspace: createTestProjectWorkspace(project('release')) as never,
        documents: createWorkspaceDocuments(),
        languageService
      })
    )
    const contexts = [
      services.contexts().model,
      services.contexts().particle,
      services.contexts().texture
    ]
    const before = contexts.map(context => context.revision!())
    const { previewReleaseChanged } = await import('~/workbench/preview/previewReleaseRevision')
    previewReleaseChanged()
    await whenSettled()
    expect(contexts.map(context => context.revision!())).toEqual(before.map(value => value + 1))
    expect(services.contexts().model).toBe(contexts[0])
    expect(services.contexts().texture).toBe(contexts[2])
  })

  it('does not reuse a palette store when a project is reopened with the same id', async () => {
    const firstProject = project('demo')
    const secondProject = project('demo')
    const workspace = createTestProjectWorkspace(firstProject)
    const services = previewServices(workspace, {
      captureWorkspaceFileChanges: () => vi.fn(async () => undefined)
    })

    const firstPalette = services.contexts().texture.paletteStore
    workspace.select(() => secondProject)
    await whenSettled()
    const secondPalette = services.contexts().texture.paletteStore

    expect(firstPalette).toBeDefined()
    expect(secondPalette).toBeDefined()
    expect(secondPalette).not.toBe(firstPalette)
  })
})

it('reads unsaved sources consistently and rejects a previous project context', async () => {
  const opened = project('first')
  const documents = createWorkspaceDocuments()
  const workspace = createTestProjectWorkspace(opened, documents)
  documents.open({ path: 'a.json', content: '{"live":true}', dirty: true })
  documents.controller.sources.set('a.png', new Uint8Array([7]))
  const services = previewServices(workspace, { documents })
  const model = services.contexts().model
  const particle = services.contexts().particle
  const image = services.contexts().texture
  await expect(model.readText('a.json')).resolves.toBe('{"live":true}')
  for (const context of [model, particle, image]) {
    await expect(context.readBytes('a.png')).resolves.toEqual(new Uint8Array([7]))
  }
  expect(opened.fs.readBytes).not.toHaveBeenCalled()
  workspace.select(() => project('second'))
  await expect(model.readBytes('a.png')).rejects.toThrow('stale')
  await documents.dispose()
  documents.controller.sources.set('a.png', new Uint8Array([8]))
  await expect(services.contexts().model.readBytes('a.png')).resolves.toEqual(new Uint8Array([8]))
})

it('rejects writes from a disposed activation even when the project object is unchanged', async () => {
  const opened = project('same-project')
  const documents = createWorkspaceDocuments()
  const services = previewServices(createTestProjectWorkspace(opened), { documents })
  const previous = services.contexts().particle
  await documents.dispose()
  await expect(previous.writeBytes!('a.png', new Uint8Array([1]))).rejects.toThrow('stale')
  expect(opened.fs.writeBytes).not.toHaveBeenCalled()
  expect(documents.controller.sources.getBytes('a.png')).toBeNull()
})

it('discards unsaved edits of a deleted file only if the editor asks for it', async () => {
  const removeFile = vi.fn(async () => {})
  const discarded = new DiscardedEdits([])
  const services = previewServices(createTestProjectWorkspace(project('delete')), {
    deleteFile: removeFile
  })
  await services.editors().deleteFile('a.json')
  expect(removeFile).toHaveBeenLastCalledWith('a.json', undefined)
  // Studios undo the creation of a file this way, after they compared its contents.
  await services.contexts().model.removeFile!('a.json', discarded)
  expect(removeFile).toHaveBeenLastCalledWith('a.json', discarded)
})

it.each([false, true])(
  'preserves an admitted preview byte save after retirement without publishing stale assets (failure: %s)',
  async fails => {
    const opened = project('byte-save')
    const documents = createWorkspaceDocuments()
    const services = previewServices(createTestProjectWorkspace(opened), {
      documents,
      captureWorkspaceFileChanges: () => vi.fn(async () => {})
    })
    let resolve!: () => void, reject!: (error: Error) => void
    opened.fs.writeBytes.mockImplementationOnce(
      () =>
        new Promise<void>((done, fail) => {
          resolve = done
          reject = fail
        })
    )
    const context = services.contexts().particle
    const changes = vi.fn()
    const stop = context.subscribeAssetChanges!(changes)
    const failure = new Error('Preview storage disconnected')
    const writing = context.writeBytes!('a.png', new Uint8Array([1]))
    const result = fails
      ? expect(writing).rejects.toBe(failure)
      : expect(writing).resolves.toBeUndefined()
    await vi.waitFor(() => expect(opened.fs.writeBytes).toHaveBeenCalledOnce())
    documents.startProject(null)
    documents.controller.sources.set('a.png', new Uint8Array([2]))
    if (fails) reject(failure)
    else resolve()
    await result
    expect(documents.controller.sources.capture()).toEqual([
      { path: 'a.png', kind: 'binary-overlay', bytes: new Uint8Array([2]) }
    ])
    expect(changes).not.toHaveBeenCalled()
    stop()
    await documents.dispose()
  }
)

it('asks the release about a vanilla file, but nobody about a file that was opened by itself', async () => {
  const openedFiles = createOpenedFileStore(editorCatalog().tabs)
  const version = { edition: 'stable', version: '1.21.0', revision: 'a'.repeat(40) }
  openedFiles.registerVanillaCatalog({
    version,
    files: [{ path: 'resource_pack/models/entity/cow.geo.json' }]
  } as never)
  const loose = openedFiles.add({
    id: 'loose',
    name: 'cow.geo.json',
    read: async () => new Uint8Array(),
    write: async () => {}
  })
  const vanilla = openedFiles.listResourceFiles().find(path => path !== loose)!
  const workspace = createTestProjectWorkspace(project('vanilla'))
  const services = previewServices(workspace, { openedFiles })
  const { model } = services.contexts()
  const params = { fileType: 'geometry', cacheKey: 'identifier' }
  for (const request of [requests.cache, requests.assets, requests.visual, requests.group])
    request.mockClear()
  expect(await model.requestLightningCacheData({ ...params, path: loose })).toEqual({})
  expect(await model.requestModelAssets(loose)).toEqual({ seedIdentifiers: [], owners: [] })
  expect(await model.requestFeatureVisual!(loose)).toEqual(noFeatureVisual())
  expect(await model.requestFeatureGroup!(loose)).toEqual({})
  for (const request of [requests.cache, requests.assets, requests.visual, requests.group])
    expect(request).not.toHaveBeenCalled()
  expect(await model.requestLightningCacheData({ ...params, path: vanilla })).toEqual({
    identifier: ['geometry.test']
  })
  expect(await model.requestModelAssets(vanilla)).toMatchObject({ seedIdentifiers: ['demo:seed'] })
  await model.requestFeatureVisual!(vanilla)
  const { vanillaQueries } = await import('@salplabs/ide-runtime/browser')
  expect(requests.visual).toHaveBeenCalledExactlyOnceWith(vanillaQueries, vanilla, version)
  expect(await model.requestFeatureGroup!(vanilla)).toMatchObject({ seedIdentifier: 'demo:seed' })
})

it('writes what a studio changes of a file that was opened by itself to that file', async () => {
  const opened = project('loose-write')
  const openedFiles = createOpenedFileStore(editorCatalog().tabs)
  const write = vi.fn(async (_bytes: Uint8Array) => {})
  const loose = openedFiles.add({
    id: 'loose',
    name: 'cow.geo.json',
    read: async () => new Uint8Array(),
    write
  })
  const services = previewServices(createTestProjectWorkspace(opened), { openedFiles })
  const { model } = services.contexts()
  await model.writeText!(loose, '{}')
  await model.writeBytes!(loose, new Uint8Array([1]))
  expect(write.mock.calls).toEqual([[new TextEncoder().encode('{}')], [new Uint8Array([1])]])
  expect(opened.fs.writeText).not.toHaveBeenCalled()
  expect(opened.fs.writeBytes).not.toHaveBeenCalled()
})

it('publishes a studio text write to the language service with its source', async () => {
  const opened = {
    ...project('text-save'),
    session: { applyChanges: vi.fn(async () => undefined) }
  }
  const documents = createWorkspaceDocuments()
  const published = vi.fn(async (..._args: unknown[]) => undefined)
  const services = previewServices(createTestProjectWorkspace(opened), {
    documents,
    captureWorkspaceFileChanges: () => published
  })
  const source = '{ "minecraft:client_entity": {} }'
  await services.contexts().model.writeText!('RP/entity/demo.json', source)
  expect(opened.fs.writeText).toHaveBeenCalledWith('RP/entity/demo.json', source)
  expect(opened.fs.writeBytes).not.toHaveBeenCalled()
  // The index reads the new source, not an empty one.
  expect(opened.session.applyChanges).toHaveBeenCalledWith([
    { path: 'RP/entity/demo.json', kind: 'upsert' }
  ])
  expect(published).toHaveBeenCalledWith('RP/entity/demo.json', source, undefined)
  await documents.dispose()
})

it('shows a studio text write in a clean open editor, so the next read is not stale', async () => {
  const opened = {
    ...project('open-editor'),
    session: { applyChanges: vi.fn(async () => undefined) }
  }
  const documents = createWorkspaceDocuments()
  documents.open({ path: 'RP/entity/demo.json', content: '{"old":true}', dirty: false })
  const services = previewServices(createTestProjectWorkspace(opened), {
    documents,
    captureWorkspaceFileChanges: () => async () => undefined
  })
  const model = services.contexts().model
  await model.writeText!('RP/entity/demo.json', '{"new":true}')
  await expect(model.readText('RP/entity/demo.json')).resolves.toBe('{"new":true}')
  expect(documents.getResource('RP/entity/demo.json')?.dirty.value).toBe(false)
  await documents.getResource('RP/entity/demo.json')!.undo()
  await expect(model.readText('RP/entity/demo.json')).resolves.toBe('{"old":true}')
  await documents.dispose()
})

it('does not replace a draft typed while a studio write waits for its path', async () => {
  const opened = {
    ...project('pending-editor'),
    session: { applyChanges: vi.fn(async () => undefined) }
  }
  const documents = createWorkspaceDocuments()
  const path = 'RP/entity/demo.json'
  documents.open({ path, content: '{}' })
  const file = documents.getResource(path)!
  await file.flush()
  const services = previewServices(createTestProjectWorkspace(opened), {
    documents,
    captureWorkspaceFileChanges: () => async () => undefined
  })
  const wait = Promise.withResolvers<void>()
  const prior = documents.controller.write(path, () => wait.promise)
  const pending = services.contexts().model.writeText!(path, '{"new":true}')
  await file.commit('{"mine":true}')
  wait.resolve()
  await prior
  await expect(pending).rejects.toThrow(path)
  expect(opened.fs.writeText).not.toHaveBeenCalled()
  expect(file.snapshot()).toMatchObject({ dirty: true, source: '{"mine":true}' })
  await documents.dispose()
})

it('publishes a studio write and keeps what somebody typed during it', async () => {
  const opened = {
    ...project('typed-during-write'),
    session: { applyChanges: vi.fn(async () => undefined) }
  }
  const documents = createWorkspaceDocuments()
  const path = 'RP/entity/demo.json'
  documents.open({ path, content: '{}' })
  const file = documents.getResource(path)!
  await file.flush()
  const published = vi.fn(async () => undefined)
  const services = previewServices(createTestProjectWorkspace(opened), {
    documents,
    captureWorkspaceFileChanges: () => published
  })
  opened.fs.writeText.mockImplementationOnce(async () => {
    await file.commit('{"mine":true}')
  })
  await services.contexts().model.writeText!(path, '{"new":true}')
  expect(published).toHaveBeenCalledWith(path, '{"new":true}', undefined)
  expect(file.snapshot()).toMatchObject({
    dirty: true,
    source: '{"mine":true}',
    sourceConflict: true
  })
  await documents.dispose()
})

it('rejects a preview save retired before physical write admission', async () => {
  const opened = project('byte-preflight')
  const documents = createWorkspaceDocuments()
  const services = previewServices(createTestProjectWorkspace(opened), {
    documents,
    captureWorkspaceFileChanges: () => vi.fn(async () => {})
  })
  const writing = services.contexts().particle.writeBytes!('a.png', new Uint8Array([1]))
  const result = expect(writing).rejects.toThrow('stale')
  documents.startProject(null)
  await result
  expect(opened.fs.writeBytes).not.toHaveBeenCalled()
  await documents.dispose()
})

it('drops clean byte caches on disk notifications while keeping unsaved edits', async () => {
  const opened = project('disk-change')
  opened.fs.readBytes.mockResolvedValue(new Uint8Array([3]))
  const documents = createWorkspaceDocuments()
  const workspace = createTestProjectWorkspace(opened, documents)
  documents.controller.sources.setDocument('a.png', new Uint8Array([1]))
  documents.controller.sources.set('b.png', new Uint8Array([2]))
  const services = previewServices(workspace, {
    documents,
    captureWorkspaceFileChanges: () => vi.fn(async () => {})
  })
  const notify = services.publisher.captureFileChangeNotifications(
    captureProjectOperation(workspace.projectNow as never, documents)!
  )
  await notify('a.png', '')
  await notify('b.png', '')
  await expect(services.contexts().texture.readBytes('a.png')).resolves.toEqual(new Uint8Array([3]))
  await expect(services.contexts().texture.readBytes('b.png')).resolves.toEqual(new Uint8Array([2]))
})

it('does not emit an old project notification after an awaited language update', async () => {
  const workspace = createTestProjectWorkspace(project('old'))
  const documents = createWorkspaceDocuments()
  let finish!: () => void
  const services = previewServices(workspace, {
    documents,
    captureWorkspaceFileChanges: () => () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  })
  const notify = services.publisher.captureFileChangeNotifications(
    captureProjectOperation(workspace.projectNow as never, documents)!
  )
  const notification = notify('a.json', '{"old":true}')
  workspace.select(() => project('new'))
  const changed = vi.fn()
  services.contexts().model.subscribeAssetChanges!(changed)
  finish()
  await notification
  expect(changed).not.toHaveBeenCalled()
})

it('keeps the neutral resource port within its captured project across awaited reads and subscriptions', async () => {
  const opened = project('captured')
  let finish!: (bytes: Uint8Array<ArrayBuffer>) => void
  opened.fs.readBytes.mockImplementationOnce(
    () =>
      new Promise<Uint8Array<ArrayBuffer>>(resolve => {
        finish = resolve
      })
  )
  const workspace = createTestProjectWorkspace(opened)
  const documents = createWorkspaceDocuments()
  const services = previewServices(workspace, { documents })
  const resources = services.editors()
  const bytesChanged = vi.fn()
  const sourceChanged = vi.fn()
  const stopBytes = resources.subscribeBytes('RP/a.png', bytesChanged)
  const stopSources = resources.subscribeProjectChanges(sourceChanged)
  const pendingRead = resources.readBytes('RP/a.png')
  workspace.select(() => project('replacement'))
  finish(new Uint8Array([1]))
  await expect(pendingRead).rejects.toThrow('stale')
  services.publisher.emitAssetChange({
    path: 'RP/a.png',
    kind: 'texture',
    content: new Uint8Array([9])
  })
  expect(bytesChanged).not.toHaveBeenCalled()
  expect(sourceChanged).not.toHaveBeenCalled()
  await expect(resources.readText('RP/a.json')).rejects.toThrow('stale')
  stopBytes()
  stopSources()
  await documents.dispose()
})

it('reports a changed file to its editor from disk, not from the unsaved buffer', async () => {
  const opened = project('disk')
  opened.fs.readBytes.mockResolvedValue(new Uint8Array([7]))
  const documents = createWorkspaceDocuments()
  const services = previewServices(createTestProjectWorkspace(opened), { documents })
  documents.controller.sources.setDocument('RP/a.png', new Uint8Array([1]), true)
  const changed = vi.fn()
  const stop = services.editors().subscribeBytes('RP/a.png', changed)
  services.publisher.emitAssetChange({ path: 'RP/a.png', kind: 'texture' })
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(new Uint8Array([7])))
  stop()
  await documents.dispose()
})

it('reports unsaved buffers as project changes, so jigsaw previews follow edits', async () => {
  const opened = project('buffers')
  const workspace = createTestProjectWorkspace(opened)
  const documents = createWorkspaceDocuments()
  const services = previewServices(workspace, { documents })
  const changed = vi.fn()
  const stop = services.editors().subscribeProjectChanges(changed)
  documents.controller.sources.setDocument(
    'BP/worldgen/template_pools/tower.json',
    new TextEncoder().encode('{}'),
    true
  )
  expect(changed).toHaveBeenCalledWith('BP/worldgen/template_pools/tower.json')
  stop()
  documents.controller.sources.setDocument(
    'BP/worldgen/template_pools/tower.json',
    new Uint8Array()
  )
  expect(changed).toHaveBeenCalledOnce()
  await documents.dispose()
})

it.each(['project switch', 'same project source reset'])(
  'rejects an in-flight Model index response after %s',
  async change => {
    const opened = project('index-owner')
    const documents = createWorkspaceDocuments()
    const workspace = createTestProjectWorkspace(opened)
    const services = previewServices(workspace, { documents, indexed: true })
    let finish!: (value: { identifier: string[] }) => void
    requests.cache.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    const context = services.contexts().model
    const pending = context.requestLightningCacheData({
      fileType: 'geometry',
      path: 'RP/models/cow.geo.json'
    })
    // The request asks for the vanilla release before it reaches the index.
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    if (change === 'project switch') workspace.select(() => project('next'))
    else await documents.disposeActivation()
    finish({ identifier: ['stale'] })
    await expect(pending).rejects.toThrow('stale')
    await documents.dispose()
  }
)

it('revokes Particle index results and subscriptions with the owning activation', async () => {
  const workspace = createTestProjectWorkspace(project('particle'))
  const documents = createWorkspaceDocuments()
  const services = previewServices(workspace, { documents, indexed: true })
  const context = services.contexts().particle
  const changes = vi.fn()
  const stop = context.subscribeAssetChanges!(changes)
  let finish!: (value: { identifier: string[] }) => void
  requests.cache.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const pending = context.requestLightningCacheData({ fileType: 'particle' })
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  await documents.dispose()
  finish({ identifier: ['old'] })
  await expect(pending).rejects.toThrow('stale')
  services.publisher.emitAssetChange({ path: 'RP/particles/next.json', kind: 'particle' })
  expect(changes).not.toHaveBeenCalled()
  await expect(context.requestLightningCacheData({ fileType: 'particle' })).rejects.toThrow('stale')
  stop()
})

it('revokes queued palette writes and replaces its store after an activation reset', async () => {
  const opened = project('palette-owner')
  let finish!: (source: string) => void
  opened.fs.readText.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const documents = createWorkspaceDocuments()
  const refreshGitStatus = vi.fn(async () => {})
  const services = previewServices(createTestProjectWorkspace(opened), {
    documents,
    refreshGitStatus
  })
  const palette = services.contexts().texture.paletteStore!
  const pending = palette.create('Old palette', ['#112233'])
  const rejected = expect(pending).rejects.toThrow('stale')
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  await documents.dispose()
  finish('{"version":1,"palettes":[]}')
  await rejected
  expect(opened.fs.writeText).not.toHaveBeenCalled()
  expect(refreshGitStatus).not.toHaveBeenCalled()
  expect(services.contexts().texture.paletteStore).not.toBe(palette)
})

it.each([false, true])(
  'preserves an admitted palette save after retirement without refreshing the next project (failure: %s)',
  async fails => {
    const opened = project('palette-save')
    opened.fs.readText.mockResolvedValue('{"version":1,"palettes":[]}')
    let resolve!: () => void, reject!: (error: Error) => void
    opened.fs.writeText.mockImplementationOnce(
      () =>
        new Promise<void>((done, fail) => {
          resolve = done
          reject = fail
        })
    )
    const documents = createWorkspaceDocuments()
    const refreshGitStatus = vi.fn(async () => {})
    const services = previewServices(createTestProjectWorkspace(opened), {
      documents,
      refreshGitStatus
    })
    const failure = new Error('Palette storage disconnected')
    const palette = services.contexts().texture.paletteStore!
    const writing = palette.create('Saved palette', ['#112233'])
    const result = fails
      ? expect(writing).rejects.toBe(failure)
      : expect(writing).resolves.toMatchObject({ name: 'Saved palette' })
    await vi.waitFor(() => expect(opened.fs.writeText).toHaveBeenCalledOnce())
    documents.startProject(opened as never)
    flush()
    const next = services.contexts().texture.paletteStore!
    expect(next).not.toBe(palette)
    if (fails) reject(failure)
    else resolve()
    await result
    expect(next.palettes()).toEqual([])
    expect(refreshGitStatus).not.toHaveBeenCalled()
    await documents.dispose()
  }
)

it('never queues all-group queries without a current indexed project connection', async () => {
  requests.groups.mockClear()
  const workspace = createTestProjectWorkspace<ReturnType<typeof project> | null>(project('cold'))
  const [connection, setConnection] = createSignal<unknown>({ ready: new Promise(() => {}) })
  const [indexReady, setIndexReady] = createSignal(false)
  const languageService = {
    connection,
    setConnection,
    indexReady,
    setIndexReady,
    indexRevision: createSignal(0)[0]
  }
  const services = owned(() =>
    provideProjectEditors({
      workspace: workspace as never,
      documents: createWorkspaceDocuments(),
      languageService
    })
  )
  await expect(services.requestFeatureGroups()).resolves.toEqual([])
  languageService.setIndexReady(() => true)
  languageService.setConnection(() => null)
  await expect(services.requestFeatureGroups()).resolves.toEqual([])
  languageService.setConnection(() => ({}))
  workspace.select(() => null)
  await expect(services.requestFeatureGroups()).resolves.toEqual([])
  expect(requests.groups).not.toHaveBeenCalled()
})

it.each([
  'project',
  'activation',
  'connection',
  'revision',
  'not-ready',
  'session',
  'storage'
] as const)('rejects all-groups completion after %s changes', async replacement => {
  const opened = project('same')
  const { workspace, documents, languageService, services } = indexedPreview(opened)
  let finish!: (groups: import('@salplabs/ide-runtime/protocol').FeatureGroup[]) => void
  requests.groups.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const pending = services.requestFeatureGroups()
  if (replacement === 'project') workspace.select(() => ({ ...opened }))
  else if (replacement === 'activation') documents.startProject(null)
  else if (replacement === 'connection') languageService.setConnection(() => ({}))
  else if (replacement === 'revision') languageService.setIndexRevision(previous => previous + 1)
  else if (replacement === 'session') opened.session = {}
  else if (replacement === 'storage')
    await documents.controller.write('BP/saved.json', async () => {})
  else languageService.setIndexReady(() => false)
  finish([{ seedPath: 'old.json', members: [] }])
  await expect(pending).rejects.toThrow('stale')
  await documents.dispose()
})

it('joins only current saved-build imports and updates their availability without building', async () => {
  const groups = [
    {
      seedPath: 'BP/entities/demo.json',
      members: [{ path: 'BP/entities/demo.json', kind: 'entity', role: 'seed', identifiers: [] }]
    }
  ]
  requests.groups.mockResolvedValue(groups)
  const snapshot = vi.fn(async () => ({
    built: true,
    current: true,
    nodes: [{ path: 'BP/entities/demo.json', imports: ['BP/shared/base.json'] }]
  }))
  const opened = { ...project('imports'), session: { dependencyGraph: snapshot } }
  const { documents, services } = indexedPreview(opened)
  expect(services.featureImportsState()).toBe('not-built')
  const current = await services.requestFeatureGroups()
  expect(current[0]!.members).toContainEqual({
    path: 'BP/shared/base.json',
    kind: 'file',
    role: 'imported',
    identifiers: []
  })
  expect(services.featureImportsState()).toBe('ready')
  snapshot.mockResolvedValue({ built: true, current: false, nodes: [] })
  expect(await services.requestFeatureGroups()).toEqual(groups)
  expect(services.featureImportsState()).toBe('stale')
  await documents.disposeActivation()
  expect(services.featureImportsState()).toBe('not-built')
  await documents.dispose()
})

it('keeps the newest saved-build import status when same-index queries complete in reverse order', async () => {
  type Groups = import('@salplabs/ide-runtime/protocol').FeatureGroup[]
  type Graph = import('@salplabs/ide-runtime/protocol').BuildDependencyGraph
  let finishOldGroups!: (groups: Groups) => void
  let finishNewGroups!: (groups: Groups) => void
  let finishOldGraph!: (graph: Graph) => void
  let finishNewGraph!: (graph: Graph) => void
  requests.groups.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finishOldGroups = resolve
      })
  )
  requests.groups.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finishNewGroups = resolve
      })
  )
  const dependencyGraph = vi
    .fn<() => Promise<Graph>>()
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishOldGraph = resolve
        })
    )
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishNewGraph = resolve
        })
    )
  const opened = { ...project('reverse-imports'), session: { dependencyGraph } }
  const workspace = createTestProjectWorkspace(opened)
  const documents = createWorkspaceDocuments()
  const languageService = {
    connection: createSignal<unknown>({})[0],
    indexReady: () => true,
    indexRevision: createSignal(7)[0]
  }
  const services = owned(() =>
    provideProjectEditors({
      workspace: workspace as never,
      documents,
      languageService
    })
  )
  const old = services.requestFeatureGroups()
  const rejectedOld = expect(old).rejects.toThrow('stale')
  const latest = services.requestFeatureGroups()
  finishNewGroups([{ seedPath: 'BP/entities/new.json', members: [] }])
  finishNewGraph({ built: true, current: true, nodes: [] })
  await expect(latest).resolves.toEqual([{ seedPath: 'BP/entities/new.json', members: [] }])
  expect(services.featureImportsState()).toBe('ready')
  finishOldGroups([{ seedPath: 'BP/entities/old.json', members: [] }])
  finishOldGraph({ built: false, current: false, nodes: [] })
  await rejectedOld
  expect(services.featureImportsState()).toBe('ready')
  expect(languageService.indexRevision()).toBe(7)
  await documents.dispose()
})

it('batches captured language publication while preserving asset policy and project ownership', async () => {
  const workspace = createTestProjectWorkspace(project('bulk'))
  const documents = createWorkspaceDocuments()
  const batch = vi.fn(async (_changes: readonly { path: string; source: string | null }[]) => {})
  const single = Object.assign(
    vi.fn(async () => {}),
    { batch }
  )
  const services = previewServices(workspace, {
    documents,
    captureWorkspaceFileChanges: () => single
  })
  const changed = vi.fn()
  services.contexts().model.subscribeAssetChanges!(changed)
  documents.controller.sources.setDocument('a.json', new Uint8Array([1]), false)
  const notify = services.publisher.captureFileChangeNotifications(
    captureProjectOperation(workspace.projectNow as never, documents)!
  )
  const changes = [
    { path: 'a.json', source: '{}' },
    { path: 'b.json', source: '{}' }
  ]
  await notify.batch!(changes, { emitAssetChange: false })
  expect(batch).toHaveBeenCalledExactlyOnceWith(changes)
  expect(single).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
  expect(documents.controller.sources.getBytes('a.json')).toEqual(new Uint8Array([1]))
  await notify.batch!(changes)
  expect(changed).toHaveBeenCalledTimes(2)
  expect(documents.controller.sources.getBytes('a.json')).toBeNull()
  workspace.select(() => project('replacement'))
  await notify.batch!(changes)
  expect(batch).toHaveBeenCalledTimes(2)
})

describe('project resource createText', () => {
  const path = 'BP/worldgen/template_pools/halls.json'
  function harness() {
    const files = new Map<string, Uint8Array>()
    const fs = {
      list: vi.fn(async () => []),
      exists: vi.fn(async (target: string) => files.has(target)),
      readText: vi.fn(async (target: string) => new TextDecoder().decode(files.get(target))),
      readBytes: vi.fn(async (target: string) => files.get(target) ?? new Uint8Array()),
      writeText: vi.fn(),
      writeBytes: vi.fn(async (target: string, bytes: Uint8Array) => {
        files.set(target, new Uint8Array(bytes))
      }),
      createDirectory: vi.fn(async () => {}),
      remove: vi.fn(async (target: string) => {
        files.delete(target)
      })
    }
    const opened = { id: 'pools', fs, session: { applyChanges: vi.fn(async () => undefined) } }
    const notify = Object.assign(
      vi.fn(async () => {}),
      { batch: vi.fn(async () => {}) }
    )
    const scheduleWatchBuild = vi.fn()
    const documents = createWorkspaceDocuments()
    const services = previewServices(createTestProjectWorkspace(opened), {
      documents,
      captureWorkspaceFileChanges: () => notify,
      scheduleWatchBuild
    })
    const resources = services.editors()
    return { files, fs, opened, notify, scheduleWatchBuild, documents, resources }
  }

  it('retires old create commands even when the same project opens again', async () => {
    const test = harness()
    test.documents.startProject(null)
    await expect(test.resources.createText(path, '{}')).rejects.toThrow(/stale/)
    expect(test.fs.writeBytes).not.toHaveBeenCalled()
    await test.documents.dispose()
  })

  it('refuses a path open unsaved in an editor before writing', async () => {
    const test = harness()
    test.documents.openInBackground({ path, content: '{}', dirty: true, preview: false })
    await expect(test.resources.createText(path, '{"pool":true}')).rejects.toThrow(
      `${path} already exists.`
    )
    expect(test.fs.writeBytes).not.toHaveBeenCalled()
    expect(test.opened.session.applyChanges).not.toHaveBeenCalled()
    await test.documents.dispose()
  })

  it('leaves no file when the write fails', async () => {
    const test = harness()
    test.fs.writeBytes.mockImplementation(async (target: string, bytes: Uint8Array) => {
      test.files.set(target, new Uint8Array(bytes))
      throw new Error('Disk full')
    })
    await expect(test.resources.createText(path, '{"pool":true}')).rejects.toThrow('Disk full')
    expect([...test.files.keys()]).toEqual([])
    expect(test.opened.session.applyChanges).not.toHaveBeenCalled()
    expect(test.scheduleWatchBuild).not.toHaveBeenCalled()
    await test.documents.dispose()
  })

  it('writes a new file and publishes it once to editors', async () => {
    const test = harness()
    const changed = vi.fn()
    const stop = test.resources.subscribeProjectChanges(changed)
    await test.resources.createText(path, '{"pool":true}')
    expect(new TextDecoder().decode(test.files.get(path))).toBe('{"pool":true}')
    expect(test.opened.session.applyChanges).toHaveBeenCalledExactlyOnceWith([
      { path, kind: 'upsert' }
    ])
    expect(test.notify.batch).toHaveBeenCalledOnce()
    expect(test.scheduleWatchBuild).toHaveBeenCalledOnce()
    expect(changed).toHaveBeenCalledWith(path)
    await expect(test.resources.createText(path, '{}')).rejects.toThrow(`${path} already exists.`)
    stop()
    await test.documents.dispose()
  })
})

describe('block texture overlays', () => {
  it('sends only the unsaved images a batch can resolve to', async () => {
    const services = previewServices(createTestProjectWorkspace(project('textures')))
    const expected = [
      'RP/textures/blocks/stone.png',
      'RP/textures/blocks/stone.tga',
      'packs/RP/textures/blocks/leaves_oak_opaque.png',
      'RP/textures/entity/sign.png'
    ]
    const others = [
      'RP/textures/blocks/dirt.png',
      'RP/textures/blocks/mossy_stone.png',
      'RP/textures/blocks/stone.json'
    ]
    for (const path of [...expected, ...others])
      services.documents.controller.sources.set(path, new Uint8Array([1]))
    await services.contexts().model.requestBlockTextures!({
      frames: ['textures/blocks/stone', 'textures/blocks/leaves_oak'],
      sheets: ['textures/entity/sign.png'],
      tile: 64
    })
    expect(requests.blocks).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        overlays: expected.map(path => ({
          path,
          kind: 'binary-overlay',
          bytes: new Uint8Array([1])
        }))
      })
    )
    await services.documents.dispose()
  })
})

it.each([
  ['salp/scenarios.json', true, '{\n\t"a": 1\n}\n'],
  ['RP/entity/new.json', false, '{\n\t"a": 1\n}\n'],
  ['RP/entity/old.json', true, '{"a":1}']
])('formats %s when the app starts or owns the file', async (path, exists, expected) => {
  const opened = {
    ...project('generated'),
    session: { applyChanges: vi.fn(async () => undefined) }
  }
  opened.fs.exists.mockResolvedValue(exists)
  const services = previewServices(createTestProjectWorkspace(opened), {
    captureWorkspaceFileChanges: () => async () => undefined
  })
  await services.contexts().model.writeText!(path, '{"a":1}')
  expect(opened.fs.writeText).toHaveBeenCalledWith(path, expected)
})

it('publishes background drafts to model and particle views before indexing', async () => {
  const documents = createWorkspaceDocuments()
  const path = 'RP/particles/test.json'
  documents.openInBackground({ path, content: '{}', dirty: false, preview: false })
  documents.open({ path: 'RP/models/visible.geo.json', content: '{}', dirty: false })
  const request = vi.fn((_callback: FrameRequestCallback) => 1)
  vi.stubGlobal('requestAnimationFrame', request)
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  try {
    const workspace = createTestProjectWorkspace({
      ...project('drafts'),
      session: { applyChanges: vi.fn(async () => undefined) }
    })
    const services = previewServices(workspace, {
      documents,
      captureWorkspaceFileChanges: () => vi.fn(async () => {})
    })
    const model = vi.fn(),
      particles = vi.fn()
    const stopModel = services.contexts().model.subscribeAssetChanges!(model)
    const stopParticles = services.contexts().particle.subscribeAssetChanges!(particles)
    const resource = documents.getResource(path)!
    const notify = services.publisher.captureFileChangeNotifications(
      captureProjectOperation(workspace.projectNow as never, documents)!
    )
    await resource.commit('{"n":1}', { allowInvalid: true, deferParse: true })
    await notify(path, '{"n":1}', { overlay: true })
    await resource.commit('{"n":2}', { allowInvalid: true, deferParse: true })
    expect(model).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledOnce()
    request.mock.calls[0]![0](1)
    expect(model).toHaveBeenCalledWith(
      expect.objectContaining({ path, kind: 'particle', content: '{"n":2}' })
    )
    expect(particles.mock.calls[0]![0]).toBe(model.mock.calls[0]![0])
    await notify(path, '{"n":1}', { overlay: true })
    await notify(path, '{"n":2}', { overlay: true })
    expect(model).toHaveBeenCalledOnce()
    const { document } = resource
    const replace = (from: number, to: number, insert: string) =>
      document.edit({ changes: [{ from, to, insert: document.text.create(insert) }] })
    replace(0, document.text.length, '{"a":[1],"b":[2]}')
    request.mock.calls.at(-1)![0](2)
    const first = model.mock.calls.at(-1)![0]
    const before = await first.parseDraft()
    expect(before).toEqual({ a: [1], b: [2] })
    expect(await particles.mock.calls.at(-1)![0].parseDraft()).toBe(before)
    replace(6, 7, '-')
    replace(7, 7, '12')
    request.mock.calls.at(-1)![0](3)
    const after = await model.mock.calls.at(-1)![0].parseDraft()
    expect(after.a).toEqual([-12])
    expect(after.b).toBe(before.b)
    expect(before.a).toEqual([1])
    stopModel()
    stopParticles()
  } finally {
    await documents.dispose()
    vi.unstubAllGlobals()
  }
})

it('does not send a preview to a retired server after resolving the release', async () => {
  const { services, languageService, documents } = indexedPreview(project('reconnect'))
  requests.assets.mockClear()
  const pending = services.contexts().model.requestModelAssets('RP/models/test.geo.json')
  languageService.setConnection(() => ({}))
  await expect(pending).rejects.toThrow('stale')
  expect(requests.assets).not.toHaveBeenCalled()
  await documents.dispose()
})

it('rejects a layered answer from a replaced connection in the same project', async () => {
  const { services, languageService, documents } = indexedPreview(project('reconnect'))
  const reply = Promise.withResolvers<Awaited<ReturnType<typeof requests.assets>>>()
  requests.assets.mockClear().mockReturnValueOnce(reply.promise)
  const pending = services.contexts().model.requestModelAssets('RP/models/test.geo.json')
  await vi.waitFor(() => expect(requests.assets).toHaveBeenCalledOnce())
  languageService.setConnection(() => ({}))
  flush()
  reply.resolve({ seedIdentifiers: [], owners: [] })
  await expect(pending).rejects.toThrow('stale')
  await documents.dispose()
})

it('keeps a preview answer if a file changes while it is pending', async () => {
  const { services, languageService, documents } = indexedPreview(project('typing'))
  const pending = services.contexts().model.requestModelAssets('RP/models/test.geo.json')
  languageService.setIndexRevision(value => value + 1)
  await expect(pending).resolves.toBeDefined()
  await documents.dispose()
})

it('rejects an extension group after the index changes', async () => {
  const { services, languageService, documents } = indexedPreview(project('extension'))
  const pending = services.extensionFeatureGroups.get(
    'BP/entities/demo.json',
    new AbortController().signal
  )
  languageService.setIndexRevision(value => value + 1)
  await expect(pending).rejects.toThrow('stale')
  await documents.dispose()
})

it('discards the import status if the project file list changes during a graph read', async () => {
  const { services, documents } = indexedPreview(project('files'))
  const pending = services.requestFeatureGroups()
  services.publisher.markProjectIndexDirty()
  await expect(pending).rejects.toThrow('stale')
  expect(services.featureImportsState()).toBe('not-built')
  await documents.dispose()
})

it('invalidates a graph at build completion before Solid publishes the new revision', async () => {
  const [state, publish] = createSignal({ finishedAt: 1 })
  let current = state()
  const services = previewServices(createTestProjectWorkspace(project('build')), {
    indexed: true,
    build: { state, snapshot: () => current }
  })
  const before = services.queries.groups.capture()!
  expect(before.revision).toBe(services.queries.groups.revision())
  current = { finishedAt: 2 }
  publish(current)
  expect(before.isCurrent()).toBe(false)
  flush()
  expect(services.queries.groups.revision()).toBe(services.queries.groups.capture()!.revision)
  expect(services.queries.groups.revision()).not.toBe(before.revision)
  await services.documents.dispose()
})

it('stops waiting for jigsaw assembly when its connection ends', async () => {
  const owner = new AbortController()
  const result = Promise.withResolvers<unknown>()
  const connection = { assembleJigsaw: vi.fn(() => result.promise) }
  const services = previewServices(createTestProjectWorkspace(project('jigsaw')), {
    languageService: {
      connection: () => connection,
      connectionNow: () => ({ connection, signal: owner.signal }),
      indexReady: () => true,
      waitForIndex: async () => connection
    }
  })
  const input = { sourcePath: 'BP/worldgen/test.json', seed: 33, maxDepth: 4 }
  const pending = services.editors().assembleJigsawPreview(input)
  await Promise.resolve()
  expect(connection.assembleJigsaw).toHaveBeenCalledWith({ ...input, overlays: [] })
  owner.abort()
  const outcome = await Promise.race([
    pending.then(
      () => 'returned',
      () => 'stopped'
    ),
    new Promise(resolve => setTimeout(() => resolve('waiting'), 30))
  ])
  result.resolve({})
  await services.documents.dispose()
  expect(outcome).toBe('stopped')
})
