import { editorServices } from '../../test/editorServices'
import type { McStructurePreview } from '@salplabs/ide-runtime/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createEditorDefinitionRegistry } from '../../test/editorRegistry'
import { savesBytes, savesText } from '../../test/savedFiles'
import { encodeImageBytes } from '~/shared/image/imageCodec'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'
import { TabHost } from '~/workbench/editor/tabHost'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import {
  EditorResourceRegistry,
  type EditorResourceHandle
} from '~/workbench/resources/editorResourceStore'
import type { AnyEditorResource } from '~/workbench/resources/editorResources'
import { acquireModelResource, snapshotModelResourceState } from './model/modelEditorResource'
import {
  acquireJigsawPreviewResource,
  acquireStructureResource
} from './structure/structureResource'
import {
  acquireTextureResource,
  acquireTextureSetResource,
  type TextureResourceState
} from './texture/textureEditorResource'

const TEXT = 'Pack/scripts/a.ts'
const TEXTURE = 'Pack/textures/a.tga'
const TEXTURE_SET = 'Pack/textures/a.texture_set.json'
const STRUCTURE = 'Pack/structures/room.mcstructure'
const JIGSAW = 'Pack/worldgen/structures/room.json'
const MODEL = 'Pack/models/cow.geo.json'
const ANIMATION = 'Pack/animations/cow.animation.json'
const CREATED = 'Pack/created.json'

const pixels = (fill: number): TextureResourceState => ({
  imageData: { width: 1, height: 1, data: new Uint8ClampedArray([fill, 0, 0, 255]) } as ImageData
})
const scene: McStructurePreview = {
  size: { x: 1, y: 1, z: 1 },
  palette: [],
  primaryBlockIndices: [0],
  secondaryBlockIndices: [-1]
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** A project in memory whose files the editors of several features can open. */
async function setup() {
  const disk = new Map<string, string | Uint8Array>([
    [TEXT, 'saved'],
    [TEXTURE, await encodeImageBytes(TEXTURE, pixels(1).imageData)],
    [TEXTURE_SET, '{"format_version":"1.21.30","minecraft:texture_set":{"color":"a"}}'],
    [STRUCTURE, new Uint8Array([0])],
    [JIGSAW, '{}'],
    [MODEL, '{"format_version":"1.12.0","minecraft:geometry":[]}'],
    [ANIMATION, '{"format_version":"1.8.0","animations":{}}']
  ])
  const read = async (path: string) => {
    const content = disk.get(path)
    if (content === undefined) throw Object.assign(new Error(path), { code: 'not-found' })
    return content
  }
  const readText = async (path: string) => (await read(path)) as string
  const readBytes = async (path: string) => (await read(path)) as Uint8Array
  const writes: string[] = []
  const write = (path: string, content: string | Uint8Array) => {
    writes.push(path)
    disk.set(path, content)
  }
  const subscriptions: string[] = []
  const services = editorServices({
    readText,
    readExternalText: readText,
    readBytes,
    readExternalBytes: readBytes,
    saveText: savesText(write),
    saveBytes: savesBytes(write),
    createText: async (path, source) => void disk.set(path, source),
    deleteFile: async path => void disk.delete(path),
    subscribeBytes: path => {
      subscriptions.push(path)
      return () => void subscriptions.splice(subscriptions.indexOf(path), 1)
    },
    openMcstructureSession: async () => ({
      preview: async () => scene,
      applyEdits: async () => scene,
      undo: async () => scene,
      redo: async () => scene,
      resize: async () => scene,
      write: async () => new Uint8Array([1]),
      close: async () => {}
    }),
    assembleJigsawPreview: async () => ({
      preview: scene,
      diagnostics: [],
      pieceCount: 0,
      seed: 0,
      structure: new Uint8Array(),
      pieces: [],
      connectors: [],
      relatedPaths: [`${JIGSAW}c`]
    })
  })
  const resources = new EditorResourceRegistry(services)
  const workspace = useIdeWorkspace([], {
    tabHost: new TabHost({ registry: createEditorDefinitionRegistry(), resources })
  })
  cleanups.push(() => workspace.disposeActivation())

  const { previewResource, sourceResource } = createSessionTools({ resources })
  const acquire = {
    text: (path: string) => resources.acquireDocument(path),
    texture: (path: string) => acquireTextureResource(path, resources),
    'texture set': (path: string) => acquireTextureSetResource(path, resources),
    structure: (path: string) => acquireStructureResource(path, resources),
    jigsaw: (path: string) => acquireJigsawPreviewResource(path, resources),
    model: (path: string) =>
      acquireModelResource(
        path,
        path.replace('models', 'animations').replace('.geo.', '.animation.'),
        resources,
        sourceResource
      ),
    preview: (path: string) => previewResource('model', path)
  } satisfies Record<string, (path: string) => EditorResourceHandle<AnyEditorResource>>

  const rename = (from: string, to: string, fail?: Error) =>
    workspace.controller.renamePath(from, to, {
      async renameOnDisk() {
        if (fail) throw fail
        for (const [path, content] of [...disk])
          if (path === from || path.startsWith(`${from}/`)) {
            disk.delete(path)
            disk.set(to + path.slice(from.length), content)
          }
      },
      publishMutation: async () => {},
      remap: workspace.remapPath
    })
  /** Every path that an open resource would read, save or show. */
  const paths = () =>
    resources
      .list()
      .flatMap(resource => [
        ...(resource.sourcePaths ?? []),
        ...(resource.heldPaths ?? []),
        ...(resource.navigationPaths?.() ?? [])
      ])
  return { workspace, resources, disk, writes, subscriptions, acquire, rename, paths }
}

/** Opens every kind of file in the folder, and changes all that can be changed. */
async function openAll(f: Awaited<ReturnType<typeof setup>>) {
  const text = f.acquire.text(TEXT).resource
  const texture = f.acquire.texture(TEXTURE).resource
  const set = f.acquire['texture set'](TEXTURE_SET).resource
  const structure = f.acquire.structure(STRUCTURE).resource
  const jigsaw = f.acquire.jigsaw(JIGSAW).resource
  const model = f.acquire.model(MODEL).resource
  f.acquire.preview(MODEL)
  const linked = acquireLinkedFiles({
    tab: { id: 'studio' } as never,
    resources: f.resources
  }).resource
  model.bindSources({ geometryPath: MODEL, animationPath: ANIMATION })
  await Promise.all([set.ensureLoaded(), structure.ensureLoaded!(), texture.ensureLoaded()])
  await vi.waitFor(() => expect(jigsaw.value.value).not.toBeNull())
  await f.workspace.controller.flush()
  const { geometry, animation } = model.snapshotSources()
  await text.commit('edited')
  await texture.commit(pixels(8))
  await structure.applyEdits([{ x: 0, y: 0, z: 0, paletteIndex: 0 }])
  await geometry!.commit('{"edited":"geometry"}')
  await animation!.commit('{"edited":"animation"}')
  await linked.create(CREATED, '{}')
  await f.workspace.controller.flush()
  return { text, texture, set, structure, jigsaw, model, linked }
}

const EDITED = [TEXT, TEXTURE, STRUCTURE, MODEL, ANIMATION]
const inFolder = (paths: readonly string[], folder: string) =>
  paths.filter(path => path.includes(`${folder}/`))

it('moves every open file of a folder, and saves and undoes its changes at the new path', async () => {
  const f = await setup()
  const { text, texture, linked } = await openAll(f)
  const before = f.paths()
  for (const [from, to] of [
    ['Pack', 'Moved'],
    // A second time, because a holder can have noted only the first path.
    ['Moved', 'Other']
  ] as const) {
    await f.rename(from, to)
    expect(inFolder(f.paths(), from)).toEqual([])
    expect(inFolder(f.subscriptions, from)).toEqual([])
  }
  expect(f.paths()).toEqual(before.map(path => path.replace('Pack/', 'Other/')))
  expect(f.subscriptions.length).toBeGreaterThan(0)

  await f.workspace.saveAll()
  expect([...new Set(f.writes)].sort()).toEqual(
    EDITED.map(path => path.replace('Pack/', 'Other/')).sort()
  )
  expect(await text.undo()).toBe(true)
  expect(text.snapshot()).toMatchObject({ source: 'saved', dirty: true })
  expect(await texture.undo()).toBe(true)
  expect(texture.snapshot().value?.imageData.data[0]).toBe(1)
  expect(await linked.undo()).toBe(true)
  expect([...f.disk.keys()].filter(path => path.endsWith('created.json'))).toEqual([])
  expect(inFolder([...f.disk.keys()], 'Pack')).toEqual([])
})

it('leaves every open file where it is if the files could not be renamed', async () => {
  const f = await setup()
  const { text } = await openAll(f)
  const before = f.paths()
  await expect(f.rename('Pack', 'Moved', new Error('busy'))).rejects.toThrow('busy')
  expect(f.paths()).toEqual(before)
  expect(text.snapshot()).toMatchObject({ source: 'edited', dirty: true })
  await f.workspace.saveAll()
  expect([...new Set(f.writes)].sort()).toEqual([...EDITED].sort())
})

it.each([
  ['text', TEXT],
  ['texture', TEXTURE],
  ['texture set', TEXTURE_SET],
  ['structure', STRUCTURE],
  ['jigsaw', JIGSAW],
  ['model', MODEL],
  ['preview', MODEL]
] as const)('tells the renamed file of a %s from a new one at its old path', async (kind, path) => {
  const f = await setup()
  const renamed = f.acquire[kind](path)
  await f.workspace.controller.flush()
  f.workspace.remapPath('Pack', 'Moved')
  const moved = path.replace('Pack/', 'Moved/')
  const replacement = f.acquire[kind](path)
  expect(replacement.resource).not.toBe(renamed.resource)
  // The models use different animations now, so it is asked for with the one that moved as well.
  expect(f.acquire[kind](moved).resource).toBe(renamed.resource)
  expect(f.acquire[kind](path).resource).toBe(replacement.resource)

  f.workspace.remapPath('Moved', 'Again')
  expect(replacement.resource.sourcePaths).toContain(path)
  expect(renamed.resource.sourcePaths).toContain(path.replace('Pack/', 'Again/'))
})

it('shows a model at the new path of its files', async () => {
  const f = await setup()
  const model = f.acquire.model(MODEL).resource
  await model.load(
    snapshotModelResourceState({
      geometry: { formatVersion: '1.21.0', geometries: [], extras: {}, legacy: false },
      geometrySourceSnapshot: f.disk.get(MODEL) as string,
      geometryPath: MODEL,
      animation: null,
      animationSourceSnapshot: null,
      animationPath: ANIMATION,
      animationDirty: false,
      locks: {},
      selection: { geometry: 0, bone: null, cube: null, locator: null, face: 'north' }
    }),
    { publish: false }
  )
  model.bindSources({ geometryPath: MODEL, animationPath: ANIMATION })
  await f.workspace.controller.flush()
  await f.rename('Pack/animations', 'Pack/moved')
  expect(model.snapshot().value).toMatchObject({
    geometryPath: MODEL,
    animationPath: 'Pack/moved/cow.animation.json'
  })
  await f.rename('Pack', 'Moved')
  expect(model.snapshot().value).toMatchObject({
    geometryPath: 'Moved/models/cow.geo.json',
    animationPath: 'Moved/moved/cow.animation.json'
  })
})

it('stops looking for the map of a texture set when the folder is renamed', async () => {
  const f = await setup()
  const maps = { color: 'a', normal: 'late' }
  f.disk.set(
    TEXTURE_SET,
    JSON.stringify({ format_version: '1.21.30', 'minecraft:texture_set': maps })
  )
  const set = f.acquire['texture set'](TEXTURE_SET).resource
  await set.ensureLoaded()
  const late = 'Pack/textures/late.tga'
  f.disk.set(late, f.disk.get(TEXTURE)!)
  const { services } = f.resources
  const { readBytes } = services
  const gate = Promise.withResolvers<void>()
  const reading = Promise.withResolvers<void>()
  services.readBytes = async path => {
    if (path !== late) return readBytes!(path)
    reading.resolve()
    const bytes = await readBytes!(path)
    await gate.promise
    return bytes
  }
  const selecting = set.selectLayer('normal')
  await reading.promise
  await f.rename('Pack', 'Moved')
  gate.resolve()
  expect(await selecting).toBe(false)
  expect(inFolder(f.paths(), 'Pack')).toEqual([])
})

it('moves the unsaved bytes of an imported file and follows its changes at the new path', async () => {
  const f = await setup()
  const [from, to] = ['__opened__/1/a.tga', 'Pack/textures/imported.tga']
  f.disk.set(from, f.disk.get(TEXTURE)!)
  const texture = f.acquire.texture(from).resource
  await texture.ensureLoaded()
  await texture.commit(pixels(8))
  f.workspace.controller.sources.setDocument(from, new Uint8Array([8]), true)
  f.workspace.adoptExternalPath(from, to)
  expect(f.workspace.controller.sources.getBytes(from)).toBeNull()
  expect(f.workspace.controller.sources.getBytes(to)).toEqual(new Uint8Array([8]))
  expect(f.subscriptions).toEqual([to])
  expect(await texture.undo()).toBe(true)
  expect(texture.sourcePaths).toEqual([to])
})

it('moves unsaved bytes with a renamed folder', async () => {
  const f = await setup()
  const { sources } = f.workspace.controller
  sources.setDocument(TEXTURE, new Uint8Array([8]), true)
  await expect(f.rename('Pack', 'Moved', new Error('busy'))).rejects.toThrow('busy')
  expect(sources.getBytes(TEXTURE)).toEqual(new Uint8Array([8]))
  await f.rename('Pack', 'Moved')
  expect(sources.getBytes(TEXTURE)).toBeNull()
  expect(sources.getBytes('Moved/textures/a.tga')).toEqual(new Uint8Array([8]))
  expect(sources.capture().map(({ path }) => path)).toEqual(['Moved/textures/a.tga'])
})
