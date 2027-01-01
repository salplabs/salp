import {
  sameImageDataContent,
  sameTextureContent,
  textureSetMapPadding
} from './textureResourceValues'
import { resolveTextureSetReferencePath, sameTextureSetValue } from './textureSetDocument'
import { editorServices } from '../../../test/editorServices'
import { savesBytes, savesText } from '../../../test/savedFiles'
import { StudioDelta, StudioSnapshot } from './model/texturePixels'
import { createRoot, flush as flushSignals } from '@solidjs/signals'
import { Tape } from '@salplabs/json-source/tape'
import { createTextureStudio } from './studio/createTextureStudio'
import { describe, expect, it, vi } from 'vitest'
import {
  acquireTextureResource,
  acquireTextureSetResource,
  type TextureResource,
  type TextureResourceState
} from './textureEditorResource'
import { createEditorDefinitionRegistry, fileEditorStub } from '../../../test/editorRegistry'
import { createFileTab } from '~/workbench/tabs/ideTabs'
import { TabHost } from '~/workbench/editor/tabHost'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { decodeImageBytes, encodeImageBytes } from '~/shared/image/imageCodec'
import type { PreviewAssetStore } from '~/workbench/preview/assetStore'

function image(fill: number): ImageData {
  return {
    width: 1,
    height: 1,
    data: new Uint8ClampedArray([fill, 0, 0, 255])
  } as ImageData
}

function state(fill: number, contentRevision?: number): TextureResourceState {
  return {
    imageData: image(fill),
    contentRevision
  }
}

function bytes(fill: number): Promise<Uint8Array> {
  return encodeImageBytes('RP/textures/cow.tga', image(fill))
}

function textureSetFixture(
  source: string,
  {
    isReference = value => typeof value === 'string' && !value.startsWith('#'),
    fallback
  }: { isReference?: (value: unknown) => boolean; fallback?: Record<string, unknown> } = {}
) {
  const root = JSON.parse(source) as Record<string, unknown>
  const layers = (root['minecraft:texture_set'] ?? fallback) as Record<string, unknown>
  return {
    formatVersion: root.format_version,
    layers: Object.fromEntries(
      Object.entries(layers).map(([name, value]) => [
        name,
        { value, kind: isReference(value) ? 'reference' : 'uniform' }
      ])
    ),
    diagnostics: []
  }
}

describe('Texture Studio resource', () => {
  it('saves an edited map after selecting another map and releasing the set', async () => {
    const saved = new Map<string, Uint8Array>()
    const store = new EditorResourceRegistry(
      editorServices({
        readText: async () => '{"minecraft:texture_set":{"color":"stone","normal":"stone_normal"}}',
        readBytes: async file => {
          if (file.endsWith('.tga')) return bytes(1)
          throw new Error('Unavailable')
        },
        saveBytes: savesBytes(async (path, data) => {
          saved.set(path, data.slice())
          return true
        })
      })
    )
    const path = 'RP/stone.tga'
    const file = acquireTextureResource(path, store)
    const set = acquireTextureSetResource('RP/stone.texture_set.json', store, path)
    try {
      await set.resource.ensureLoaded()
      expect(await file.resource.commit(state(37))).toBe(true)
      expect(await set.resource.selectLayer('normal')).toBe(true)
      set.release()
      expect(await file.resource.save()).toBe(true)
      expect((await decodeImageBytes(path, saved.get(path)!)).data).toEqual(image(37).data)
    } finally {
      file.release()
      store.clear()
    }
  })

  it('uses neutral padding values for each linked map kind', () => {
    expect(textureSetMapPadding('normal')).toEqual([128, 128, 255, 255])
    expect(textureSetMapPadding('heightmap')).toEqual([127, 127, 127, 255])
    expect(textureSetMapPadding('metalness_emissive_roughness')).toEqual([0, 0, 255, 255])
    expect(textureSetMapPadding('metalness_emissive_roughness_subsurface')).toEqual([0, 0, 255, 0])
    expect(textureSetMapPadding('roughness')).toEqual([255, 255, 255, 255])
    expect(textureSetMapPadding('metalness')).toEqual([0, 0, 0, 255])
    expect(textureSetMapPadding('custom_scalar')).toEqual([0, 0, 0, 0])
  })

  it('falls back to the shared byte resolver before the preview cache is ready', async () => {
    const mapBytes = await bytes(1)
    const resolved = await resolveTextureSetReferencePath(
      'stone',
      'RP/textures/blocks/stone.texture_set.json',
      undefined,
      async path => {
        if (path === 'RP/textures/blocks/stone.tga') return mapBytes
        throw new Error(`missing ${path}`)
      }
    )

    expect(resolved).toBe('RP/textures/blocks/stone.tga')
  })

  async function linkedMaps() {
    let offline = true
    const store = new EditorResourceRegistry()
    const sourcePath = 'RP/textures/blocks/stone.texture_set.json'
    const colorPath = 'RP/textures/blocks/stone.tga'
    const normalPath = 'RP/textures/blocks/stone_normal.tga'
    const merPath = 'RP/textures/blocks/stone_mer.tga'
    store.bindServices(
      editorServices({
        readText: async () =>
          JSON.stringify({
            format_version: '1.21.30',
            'minecraft:texture_set': {
              color: 'stone',
              normal: 'stone_normal',
              metalness_emissive_roughness: 'stone_mer'
            }
          }),
        parseTextureSet: async source => textureSetFixture(source, { isReference: () => true }),
        readBytes: async path => {
          if (path === merPath && offline) throw new Error('MER map is unavailable')
          if (path === normalPath && offline) throw new Error('normal map is unavailable')
          return await bytes(1)
        },
        contexts: {
          texture: {
            assetStore: {
              resolveAssetReference: vi.fn(async (reference: string) => ({
                resolvedPath: `RP/textures/blocks/${reference}.tga`,
                release: vi.fn()
              }))
            } as unknown as PreviewAssetStore
          }
        }
      })
    )
    const handle = acquireTextureSetResource(sourcePath, store, colorPath)

    const resource = handle.resource
    expect(await resource.ensureLoaded()).toBe(true)
    await vi.waitFor(() => expect(resource.layerNames.value).toContain('normal'))
    return {
      handle,
      resource,
      colorPath,
      reconnect: () => {
        offline = false
      }
    }
  }

  it('retains unresolved map references and retries them before resizing', async () => {
    let offline = true
    const store = new EditorResourceRegistry(
      editorServices({
        readText: async () =>
          JSON.stringify({
            'minecraft:texture_set': { color: 'stone', normal: 'stone_normal', roughness: 0.4 }
          }),
        readBytes: async path => {
          if (path === 'RP/stone.tga' || (!offline && path === 'RP/stone_normal.tga'))
            return bytes(1)
          throw new Error('Unavailable')
        }
      })
    )
    const handle = acquireTextureSetResource('RP/stone.texture_set.json', store, 'RP/stone.tga')
    try {
      const set = handle.resource
      expect(await set.ensureLoaded()).toBe(true)
      expect.soft(await set.resizeAllLayers(2, 1)).toBe(false)
      expect.soft(set.imageDataForLayer('color')?.width).toBe(1)
      expect.soft(set.layerNames.value).toEqual(['color', 'normal'])
      expect.soft(set.errorForLayer('normal')).toContain('stone_normal')
      offline = false
      expect(await set.selectLayer('normal')).toBe(true)
      expect(await set.resizeAllLayers(2, 1)).toBe(true)
      expect(set.imageDataForLayer('normal')?.width).toBe(2)
    } finally {
      handle.release()
    }
  })

  it('reports unavailable maps when resizing the canvas and clears the error after retry', async () => {
    const { handle, resource, colorPath, reconnect } = await linkedMaps()
    const { studio, stop } = createRoot(stop => ({
      stop,
      studio: createTextureStudio({
        isShown: () => true,
        path: () => colorPath,
        context: () =>
          ({
            readText: async () => {
              throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
            },
            readBytes: async () => bytes(1)
          }) as never,
        resource: () => resource.activeTexture.value!,
        textureSet: () => resource
      })
    }))
    try {
      await vi.waitFor(() => {
        flushSignals()
        expect(studio.document()).not.toBeNull()
      })
      const resize = async () => {
        studio.commands.resizeCanvas(2, 1, { x: 0, y: 0 })
        await vi.waitFor(() => {
          flushSignals()
          expect(studio.resizing()).toBe(false)
        })
      }
      expect(await resource.updateTextureSetLayer('normal', 'replacement')).toBe(true)
      await resize()
      expect(studio.document()!.sprite.width).toBe(1)
      expect(studio.error()).toContain('MER map is unavailable')
      reconnect()
      await resize()
      expect(studio.document()!.sprite.width).toBe(2)
      expect(studio.error()).toBeNull()
    } finally {
      studio.dispose()
      stop()
      handle.release()
    }
  })

  it('shows maps when the set JSON was already open before the studio', async () => {
    const store = new EditorResourceRegistry(
      editorServices({
        readText: async () => '{"minecraft:texture_set":{"color":"stone","normal":"stone_normal"}}',
        readBytes: async () => bytes(1)
      })
    )
    const path = 'RP/stone.texture_set.json'
    const code = store.acquireDocument(path)
    await code.resource.flush()
    flushSignals()
    const set = acquireTextureSetResource(path, store, 'RP/stone.tga')
    try {
      await vi.waitFor(() => expect(set.resource.layerNames.value).toEqual(['color', 'normal']))
    } finally {
      set.release()
      code.release()
      store.clear()
    }
  })

  it('parses a texture set once for each version of its text', async () => {
    const wholeReads = vi.spyOn(Tape.prototype as never as { readAll(): boolean }, 'readAll')
    const parseTextureSet = vi.fn(async (source: string) => textureSetFixture(source))
    const store = new EditorResourceRegistry(
      editorServices({
        readText: async () => '{"minecraft:texture_set":{"color":"#ffffff"}}',
        parseTextureSet
      })
    )
    const handle = acquireTextureSetResource('RP/stone.texture_set.json', store)
    try {
      const set = handle.resource
      await set.ensureLoaded()
      expect(set.textureSetDocument.value?.layers.color?.value).toBe('#ffffff')
      expect(parseTextureSet).toHaveBeenCalledTimes(1)
      const document = set.sourceDocument
      await document.applyExternal('{"minecraft:texture_set":{"color":"#000000"}}')
      await vi.waitFor(() =>
        expect(set.textureSetDocument.value?.layers.color?.value).toBe('#000000')
      )
      expect(parseTextureSet).toHaveBeenCalledTimes(2)
      expect(wholeReads).not.toHaveBeenCalled()
    } finally {
      wholeReads.mockRestore()
      handle.release()
      store.clear()
    }
  })

  it('refuses to resize while the texture set file is missing', async () => {
    const setPath = 'RP/stone.texture_set.json'
    const source = '{"minecraft:texture_set":{"color":"stone"}}'
    let disk: string | null = null
    const store = new EditorResourceRegistry(
      editorServices({
        readExternalText: async () => disk as string,
        readBytes: async path => {
          if (path === 'RP/stone.tga') return bytes(1)
          throw new Error('Unavailable')
        }
      })
    )
    const handle = acquireTextureSetResource(setPath, store, 'RP/stone.tga')
    try {
      const set = handle.resource
      const document = set.sourceDocument
      expect(await set.ensureLoaded()).toBe(true)
      expect(await set.resizeAllLayers(2, 1)).toBe(false)
      expect(set.sourceError.value).toBe(`${setPath} does not exist.`)

      await document.commit(source)
      await document.revert()
      expect(await set.resizeAllLayers(2, 1)).toBe(false)
      disk = source
      await document.revert()
      expect(await set.resizeAllLayers(2, 1)).toBe(true)
      expect(set.imageDataForLayer('color')?.width).toBe(2)
    } finally {
      handle.release()
      store.clear()
    }
  })

  it('retries a linked map read without partially resizing the set', async () => {
    const { handle, resource, reconnect } = await linkedMaps()
    expect(resource.activeLayer.value).toBe('color')

    expect(await resource.selectLayer('normal')).toBe(false)
    expect(resource.activeLayer.value).toBe('color')
    expect(resource.imageDataForLayer('color')?.data[0]).toBe(1)
    expect.soft(resource.error.value).toContain('normal map is unavailable')
    expect.soft(await resource.resizeAllLayers(2, 1, 'left')).toBe(false)
    expect.soft(resource.imageDataForLayer('color')?.width).toBe(1)
    expect(await resource.selectLayer('metalness_emissive_roughness')).toBe(false)
    expect(resource.errorForLayer('metalness_emissive_roughness')).toBe('MER map is unavailable')
    expect(resource.errorForLayer('normal')).toBe('normal map is unavailable')
    reconnect()
    expect(await resource.selectLayer('normal')).toBe(true)
    expect(resource.errorForLayer('normal')).toBeNull()
    expect(await resource.resizeAllLayers(2, 1, 'left')).toBe(true)
    expect(resource.error.value).toBeNull()
    expect(resource.imageDataForLayer('normal')?.width).toBe(2)
    handle.release()
  })

  it('compares unversioned image pixels without allocating array snapshots', () => {
    expect(sameImageDataContent(image(1), image(1))).toBe(true)
    expect(sameImageDataContent(image(1), image(2))).toBe(false)
  })

  it('uses content revisions for view-only equality without scanning pixels', () => {
    const unreadableImage = {
      width: 1,
      height: 1,
      get data(): Uint8ClampedArray {
        throw new Error('pixel data should not be read')
      }
    } as ImageData

    expect(
      sameTextureContent(
        { ...state(1), imageData: unreadableImage, contentRevision: 4 },
        { ...state(2), imageData: unreadableImage, contentRevision: 4 }
      )
    ).toBe(true)
    expect(
      sameTextureContent(
        { ...state(1), imageData: unreadableImage, contentRevision: 4 },
        { ...state(2), imageData: unreadableImage, contentRevision: 5 }
      )
    ).toBe(false)
  })

  it('adopts a fresh studio strip once, protects ordinary inputs and reopens the encoded pixels', async () => {
    const store = new EditorResourceRegistry()
    const path = 'RP/textures/cow.tga'
    let disk = await bytes(1)
    store.bindServices(
      editorServices({
        readBytes: async () => disk.slice(),
        saveBytes: savesBytes(async (_, next) => {
          disk = next.slice()
          return true
        })
      })
    )
    const handle = acquireTextureResource(path, store)
    try {
      const resource = handle.resource
      await resource.ensureLoaded!()
      const before = resource.snapshot().value!.imageData
      const painted = image(22)
      await resource.commit(new StudioSnapshot(painted, 1))
      const adopted = resource.snapshot().value!.imageData
      expect(adopted.data).toBe(painted.data)
      expect(resource.history.peekUndo()?.before.imageData.data).toEqual(before.data)
      expect(before.data[0]).toBe(1)
      await resource.save()
      const ordinary = state(33, 2)
      await resource.commit(ordinary)
      ordinary.imageData.data.fill(42)
      expect(resource.snapshot().value!.imageData.data[0]).toBe(33)
      expect(adopted.data[0]).toBe(22)
      await resource.load(disk)
      expect(resource.snapshot().value!.imageData.data).toEqual(painted.data)
    } finally {
      handle.release()
      store.clear()
    }
  })

  it('drains a burst once on save while keeping each delta independently undoable', async () => {
    const store = new EditorResourceRegistry()
    const path = 'RP/textures/burst.tga'
    const overlays: Uint8Array[] = []
    let disk = await bytes(1)
    store.bindServices(
      editorServices({
        publishBinaryOverlay: (_, data) => {
          overlays.push(data)
        },
        readBytes: async () => disk.slice(),
        saveBytes: savesBytes(async (_, data) => {
          disk = data.slice()
          return true
        })
      })
    )
    const handle = acquireTextureResource(path, store)
    try {
      const resource = handle.resource
      await resource.ensureLoaded!()
      overlays.length = 0
      const start = resource.snapshot().value!
      const rect = { x: 0, y: 0, width: 1, height: 1 }
      const first = new StudioDelta(start, [{ rect, pixels: Uint32Array.of(0xff00000b) }], 1)
      const second = new StudioDelta(first, [{ rect, pixels: Uint32Array.of(0xff000016) }], 2)
      const commits = [resource.commit(first), resource.commit(second)]
      await resource.save()
      expect(await Promise.all(commits)).toEqual([true, true])
      expect(overlays).toHaveLength(1)
      expect((await decodeImageBytes(path, disk)).data[0]).toBe(22)
      expect(resource.history.undoSize).toBe(2)
      // Publishing the tail must never flatten the intermediate revision.
      expect(first.previous).toBe(start)
      expect(second.previous).toBeUndefined()
      expect(first.imageData.data[0]).toBe(11)
      expect(start.imageData.data[0]).toBe(1)
      await resource.undo()
      expect(resource.snapshot().value!.imageData.data[0]).toBe(11)
      await resource.redo()
      expect(resource.snapshot().value!.imageData.data[0]).toBe(22)
      await resource.load(disk)
      expect(resource.snapshot().value!.imageData.data[0]).toBe(22)
    } finally {
      handle.release()
      store.clear()
    }
  })

  it('keeps pixels and content revisions in one chronological history', async () => {
    const overlays: boolean[] = []
    const store = new EditorResourceRegistry(
      editorServices({
        publishBinaryOverlay: (_path, _bytes, dirty) => {
          overlays.push(dirty)
        }
      })
    )
    const handle = acquireTextureResource('RP/textures/cow.tga', store)
    await handle.resource.load(await bytes(1))
    await handle.resource.commit(state(2, 1))
    expect(handle.resource.dirty.value).toBe(true)
    expect(handle.resource.value.value?.imageData.data[0]).toBe(2)
    expect(handle.resource.value.value?.contentRevision).toBe(1)

    await handle.resource.undo()
    expect(handle.resource.value.value?.imageData.data[0]).toBe(1)
    expect(handle.resource.value.value?.contentRevision).toBeUndefined()
    expect(handle.resource.dirty.value).toBe(false)
    await handle.resource.redo()
    expect(handle.resource.value.value?.contentRevision).toBe(1)
    expect(overlays).toContain(true)
    handle.release()
  })

  it('undoes an equal-pixel revision without undoing an earlier edit', async () => {
    const store = new EditorResourceRegistry()
    const handle = acquireTextureResource('RP/textures/cow.tga', store)
    await handle.resource.load(await bytes(1))
    await handle.resource.commit({ ...state(2), contentRevision: 0 })

    await handle.resource.commit(state(2, 1))
    expect(handle.resource.history.undoSize).toBe(2)
    await handle.resource.undo()
    expect(handle.resource.value.value?.imageData.data[0]).toBe(2)
    expect(handle.resource.value.value?.contentRevision).toBe(0)
    expect(handle.resource.history.canUndo).toBe(true)
    await handle.resource.undo()
    expect(handle.resource.value.value?.imageData.data[0]).toBe(1)
    handle.release()
  })

  it('records the first studio edit after load even when the pixels match', async () => {
    // A new layer or a hidden empty layer flattens to the same pixels; the
    // studio's revision still makes it a step the IDE can undo.
    const store = new EditorResourceRegistry()
    const handle = acquireTextureResource('RP/textures/cow.tga', store)
    await handle.resource.load(await bytes(1))
    await handle.resource.commit({ ...state(1), contentRevision: 1 })
    expect(handle.resource.history.undoSize).toBe(1)
    await handle.resource.undo()
    expect(handle.resource.value.value?.contentRevision).toBeUndefined()
    handle.release()
  })

  it('does not overwrite dirty texture state with an external asset', async () => {
    const store = new EditorResourceRegistry()
    const handle = acquireTextureResource('RP/textures/cow.tga', store)
    await handle.resource.load(await bytes(1))
    await handle.resource.commit(state(2))
    expect(await handle.resource.applyExternal(await bytes(3))).toBe('conflict')
    expect(handle.resource.conflict.value).toBe(true)
    await handle.resource.resolveConflict(false)
    expect(handle.resource.value.value?.imageData.data[0]).toBe(2)
    handle.release()
  })

  it('shares one canonical byte read between acquisition and the editor pane', async () => {
    const store = new EditorResourceRegistry()
    const readBytes = vi.fn(async () => await bytes(1))
    store.bindServices(
      editorServices({
        readBytes
      })
    )
    const handle = acquireTextureResource('RP/textures/cow.tga', store)

    await handle.resource.ensureLoaded()
    await handle.resource.ensureLoaded()

    expect(readBytes).toHaveBeenCalledOnce()
    expect(handle.resource.value.value?.imageData.data[0]).toBe(1)
    handle.release()
  })

  it('does not dirty or encode a texture when the pixel content is unchanged', async () => {
    const encoded: number[] = []
    const store = new EditorResourceRegistry(
      editorServices({
        publishBinaryOverlay: (_path, bytes) => {
          encoded.push(bytes[0] ?? 0)
        }
      })
    )
    const handle = acquireTextureResource('RP/textures/cow.tga', store)
    await handle.resource.load(await bytes(1))
    await handle.resource.commit(state(1))

    expect(handle.resource.snapshot().dirty).toBe(false)
    expect(handle.resource.history.undoSize).toBe(0)
    expect(encoded).toEqual([])
    handle.release()
  })

  it('keeps decoded texture state available when a pane remounts', async () => {
    const store = new EditorResourceRegistry()
    const first = acquireTextureResource('RP/textures/cow.tga', store)
    const second = acquireTextureResource('RP/textures/cow.tga', store)
    await first.resource.load(await bytes(1))
    await first.resource.commit(state(2, 1))

    first.release()

    expect(second.resource.value.value?.imageData.data[0]).toBe(2)
    expect(second.resource.value.value?.contentRevision).toBe(1)
    expect(second.resource.dirty.value).toBe(true)
    second.release()
  })

  it('shares the flipbook sidecar through the canonical document registry', async () => {
    const store = new EditorResourceRegistry()
    const sidecarPath = 'RP/textures/cow.flipbook.json'
    store.bindServices(
      editorServices({
        readText: async path => (path === sidecarPath ? '{"frames":[]}' : ''),
        parseJsonc: async source => JSON.parse(source),
        saveText: savesText(async () => true)
      })
    )
    const texture = acquireTextureResource('RP/textures/cow.tga', store)
    await texture.resource.load(await bytes(1))

    const sidecar = texture.resource.setFlipbookDocument(sidecarPath)
    await sidecar?.flush()
    const alias = store.acquireDocument(sidecarPath)
    expect(alias.resource).toBe(sidecar)

    await sidecar?.commit('{"frames":[1]}')
    expect(alias.resource.source.value).toBe('{"frames":[1]}')
    expect(texture.resource.dirty.value).toBe(true)

    alias.release()
    texture.release()
  })

  it('keeps the document of a renamed flipbook file or texture set that it opened first', async () => {
    const { resources, remapPath } = useIdeWorkspace()
    const flipbookPath = 'RP/textures/flipbook_textures.json'
    const setPath = 'RP/textures/stone.texture_set.json'
    const saveText = vi.fn(async () => true)
    const services = Object.assign(resources.services, {
      readText: async () => '{}',
      saveText: savesText(saveText)
    })
    resources.bindServices(editorServices(services))
    const texture = acquireTextureResource('RP/textures/stone.tga', resources)
    resources.bindServices(editorServices(services))
    const set = acquireTextureSetResource(setPath, resources)
    texture.resource.setFlipbookDocument(flipbookPath)
    for (const path of [flipbookPath, setPath]) {
      const document = resources.documentAt(path)!
      await document.flush()
      await document.commit('{"a":1}', { allowInvalid: true })
      const moved = path.replace('textures/', 'textures/moved_')
      remapPath(path, moved)
      const editor = resources.acquireDocument(moved)
      expect(editor.resource).toBe(document)
      expect(document.sourcePaths).toEqual([moved])
      expect(await document.save()).toBe(true)
      expect(saveText).toHaveBeenLastCalledWith(moved, '{"a":1}')
      editor.release()
    }
    set.release()
    texture.release()
  })

  it('discards texture edits when flipbook_textures.json does not exist yet', async () => {
    const store = new EditorResourceRegistry()
    const texturePath = 'RP/textures/items/cinderpick_depleted.tga'
    const sidecarPath = 'RP/textures/flipbook_textures.json'
    const original = await encodeImageBytes(texturePath, image(1))
    const readExternalText = vi.fn(async (path: string) => {
      if (path === sidecarPath) {
        throw new DOMException(`path '${path}' not found`, 'NotFoundError')
      }
      return ''
    })
    store.bindServices(
      editorServices({
        readExternalText,
        readText: readExternalText,
        parseJsonc: async source => JSON.parse(source),
        saveText: savesText(async () => true),
        readBytes: async () => original.slice(),
        saveBytes: savesBytes(async () => true)
      })
    )
    const texture = acquireTextureResource(texturePath, store)
    await texture.resource.load(original.slice())
    await texture.resource.commit(state(2))

    const sidecar = texture.resource.setFlipbookDocument(sidecarPath)
    await sidecar?.flush()
    expect(sidecar?.observedDisk()).toBeNull()
    await sidecar?.commit(
      '[{"flipbook_texture":"textures/items/cinderpick_depleted","ticks_per_frame":10}]\n',
      { allowInvalid: true }
    )
    expect(texture.resource.dirty.value).toBe(true)

    expect(await texture.resource.revert()).toBe(true)
    expect(texture.resource.dirty.value).toBe(false)
    expect(sidecar?.dirty.value).toBe(false)
    expect(sidecar?.source.value).toBe('')
    expect(sidecar?.observedDisk()).toBeNull()
    expect(readExternalText).toHaveBeenCalledWith(sidecarPath)

    texture.release()
  })

  it('keeps the text edits of a shared sidecar when only the texture closes', async () => {
    const texturePath = 'RP/textures/items/sword.png'
    const sidecarPath = 'RP/textures/flipbook_textures.json'
    const original = await encodeImageBytes(texturePath, image(1))
    const resources = new EditorResourceRegistry(
      editorServices({
        readExternalText: async () => '[]',
        readBytes: async () => original.slice()
      })
    )
    const registry = createEditorDefinitionRegistry()
    registry.register({
      ...fileEditorStub(),
      createSession: ({ tab, resources: store }) => ({
        resources: [
          tab.path === texturePath
            ? acquireTextureResource(tab.path, store)
            : store.acquireDocument(tab.path)
        ]
      })
    })
    const host = new TabHost({ registry, resources })
    const tabs = [texturePath, sidecarPath].map(path => createFileTab({ id: path, path }))
    host.configureTabs(() => tabs)
    const texture = host.acquire(tabs[0]!)!.resources[0] as TextureResource
    await texture.ensureLoaded()
    const sidecar = texture.setFlipbookDocument(sidecarPath)!
    await sidecar.flush()
    host.acquire(tabs[1]!)
    await texture.commit(state(2))
    await sidecar.commit('[{}]')

    expect(host.unsavedWork.lostPathsNow([texturePath])).toEqual([texturePath])
    expect(await host.unsavedWork.discardTabs([texturePath])).toBe(true)
    expect(texture.bytes.value).toEqual(original)
    expect(sidecar.snapshot()).toMatchObject({ source: '[{}]', dirty: true })

    await texture.commit(state(2))
    expect(await host.unsavedWork.discardTabs([texturePath, sidecarPath])).toBe(true)
    expect(sidecar.snapshot()).toMatchObject({ source: '[]', dirty: false })
    await host.clear()
  })

  it('keeps sidecar drafts when the revert read returns nothing', async () => {
    const store = new EditorResourceRegistry()
    const texturePath = 'RP/textures/items/cinderpick_depleted.tga'
    const sidecarPath = 'RP/textures/flipbook_textures.json'
    const original = await encodeImageBytes(texturePath, image(1))
    const readExternalText = vi.fn(async (_path: string) => undefined as unknown as string)
    store.bindServices(
      editorServices({
        readExternalText,
        parseJsonc: async source => JSON.parse(source),
        saveText: savesText(async () => true),
        readBytes: async () => original.slice(),
        saveBytes: savesBytes(async () => true)
      })
    )
    const texture = acquireTextureResource(texturePath, store)
    await texture.resource.load(original.slice())

    const sidecar = texture.resource.setFlipbookDocument(sidecarPath)
    await sidecar?.flush()
    const draft = '[{"flipbook_texture":"textures/items/cinderpick_depleted"}]\n'
    await sidecar?.commit(draft, { allowInvalid: true })

    await expect(texture.resource.revert()).rejects.toThrow()
    expect(sidecar?.dirty.value).toBe(true)
    expect(sidecar?.source.value).toBe(draft)
    expect(texture.resource.dirty.value).toBe(true)

    texture.release()
  })

  it('fails the texture discard when a vanished sidecar keeps its draft', async () => {
    const store = new EditorResourceRegistry()
    const texturePath = 'RP/textures/items/cinderpick_depleted.tga'
    const sidecarPath = 'RP/textures/flipbook_textures.json'
    const original = await encodeImageBytes(texturePath, image(1))
    let sidecarOnDisk = true
    const readExternalText = vi.fn(async (path: string) => {
      if (path === sidecarPath && sidecarOnDisk) return '[]'
      throw new DOMException(`path '${path}' not found`, 'NotFoundError')
    })
    store.bindServices(
      editorServices({
        readExternalText,
        parseJsonc: async source => JSON.parse(source),
        saveText: savesText(async () => true),
        readBytes: async () => original.slice(),
        saveBytes: savesBytes(async () => true)
      })
    )
    const texture = acquireTextureResource(texturePath, store)
    await texture.resource.load(original.slice())

    const sidecar = texture.resource.setFlipbookDocument(sidecarPath)
    await sidecar?.flush()
    expect(sidecar?.observedDisk()).toBe('[]')
    const draft = '[{"flipbook_texture":"textures/items/cinderpick_depleted"}]\n'
    await sidecar?.commit(draft, { allowInvalid: true })
    sidecarOnDisk = false

    await expect(texture.resource.revert()).rejects.toThrow(/flipbook/)
    expect(sidecar?.source.value).toBe(draft)
    expect(texture.resource.dirty.value).toBe(true)

    expect(await texture.resource.discard!()).toBe(true)
    expect(texture.resource.dirty.value).toBe(false)

    texture.release()
  })

  it('shares and persists the flipbook sidecar for a texture-set resource', async () => {
    const store = new EditorResourceRegistry()
    const setPath = 'RP/textures/cow.texture_set.json'
    const colorPath = 'RP/textures/cow.tga'
    const sidecarPath = 'RP/textures/flipbook_textures.json'
    const savedText: Array<[string, string]> = []
    store.bindServices(
      editorServices({
        readText: async path =>
          path === setPath
            ? JSON.stringify({
                format_version: '1.21.30',
                'minecraft:texture_set': { color: 'cow' }
              })
            : JSON.stringify({ flipbook_textures: [] }),
        parseTextureSet: async source =>
          textureSetFixture(source, { isReference: value => typeof value === 'string' }),
        parseJsonc: async source => JSON.parse(source),
        readBytes: async () => await bytes(1),
        saveBytes: savesBytes(async () => true),
        saveText: savesText(async (path, source) => {
          savedText.push([path, source])
          return true
        }),
        contexts: {
          texture: {
            assetStore: {
              resolveAssetReference: vi.fn(async () => ({
                resolvedPath: colorPath,
                release: vi.fn()
              }))
            } as unknown as PreviewAssetStore
          }
        }
      })
    )
    const textureSet = acquireTextureSetResource(setPath, store, colorPath)

    const resource = textureSet.resource
    expect(await resource.ensureLoaded()).toBe(true)
    const sidecar = resource.activeTexture.value!.setFlipbookDocument(sidecarPath)
    await sidecar?.flush()
    const alias = store.acquireDocument(sidecarPath)
    expect(alias.resource).toBe(sidecar)

    await sidecar?.commit('{"flipbook_textures":[{"frames":[0]}]}')
    expect(resource.dirty.value).toBe(true)
    expect(await resource.save()).toBe(true)
    expect(savedText).toContainEqual([sidecarPath, '{"flipbook_textures":[{"frames":[0]}]}'])

    alias.release()
    textureSet.release()
  })

  it('resolves bare texture-set references beside the set and saves linked map edits', async () => {
    const store = new EditorResourceRegistry()
    const sourcePath = 'RP/textures/blocks/stone.texture_set.json'
    const mapBytes = new Map([
      ['RP/textures/blocks/stone.tga', await bytes(1)],
      ['RP/textures/blocks/stone_normal.tga', await bytes(2)],
      ['RP/textures/blocks/stone_mer.tga', await bytes(3)]
    ])
    const preferredPaths: Array<string | null> = []
    const assetStore = {
      resolveAssetReference: vi.fn(
        async (reference: string, _sourcePath: string, preferredPath?: string | null) => {
          preferredPaths.push(preferredPath ?? null)
          const resolvedPath =
            reference === 'stone'
              ? 'RP/textures/blocks/stone.tga'
              : reference === 'stone_normal'
                ? 'RP/textures/blocks/stone_normal.tga'
                : reference === 'stone_mer'
                  ? 'RP/textures/blocks/stone_mer.tga'
                  : null
          return resolvedPath ? { resolvedPath, release: vi.fn() } : null
        }
      )
    } as unknown as PreviewAssetStore
    store.bindServices(
      editorServices({
        readText: async () =>
          JSON.stringify({
            format_version: '1.21.30',
            'minecraft:texture_set': {
              color: 'stone',
              normal: 'stone_normal',
              metalness_emissive_roughness: 'stone_mer'
            }
          }),
        parseTextureSet: async () => ({
          formatVersion: '1.21.30',
          layers: {
            color: { value: 'stone', kind: 'reference' },
            normal: { value: 'stone_normal', kind: 'reference' },
            metalness_emissive_roughness: { value: 'stone_mer', kind: 'reference' }
          },
          diagnostics: []
        }),
        contexts: { texture: { assetStore } },
        readBytes: async path => {
          const value = mapBytes.get(path)
          if (!value) throw new Error(`missing map: ${path}`)
          return value
        },
        saveBytes: savesBytes(async (path, value) => {
          mapBytes.set(path, value)
        }),
        saveText: savesText(async () => true)
      })
    )
    const resourceHandle = acquireTextureSetResource(sourcePath, store)

    const resource = resourceHandle.resource
    expect(await resource.ensureLoaded()).toBe(true)
    const codeEditorDocument = store.acquireDocument(sourcePath)
    expect(codeEditorDocument.resource).toBe(resource.sourceDocument)
    await codeEditorDocument.resource.commit(
      JSON.stringify({
        format_version: '1.21.30',
        'minecraft:texture_set': {
          color: 'stone',
          normal: 'stone_normal',
          metalness_emissive_roughness: 'stone_mer'
        }
      })
    )
    expect(resource.sourceDocument.source.value).toContain('format_version')
    codeEditorDocument.release()
    expect(resource.activeLayer.value).toBe('color')
    expect(resource.layerNames.value).toEqual(['color', 'normal', 'metalness_emissive_roughness'])
    expect(preferredPaths).toContain('RP/textures/blocks/stone')
    expect(resource.imageDataForLayer('normal')?.data[0]).toBe(2)
    expect(resource.value.value?.imageData.data[0]).toBe(1)
    expect(await resource.resizeAllLayers(2, 1, 'left')).toBe(true)
    expect(resource.value.value?.imageData.width).toBe(2)
    expect(resource.imageDataForLayer('normal')?.data[4]).toBe(128)
    expect(resource.imageDataForLayer('metalness_emissive_roughness')?.data[6]).toBe(255)
    // An editor that resized its own layered document supplies the active map's pixels.
    const layered = { width: 3, height: 1, data: new Uint8ClampedArray(12).fill(7) } as ImageData
    expect(
      await resource.resizeAllLayers(3, 1, 'left', {
        resource: resource.activeTexture.value!,
        imageData: layered,
        contentRevision: 42
      })
    ).toBe(true)
    expect(resource.value.value?.imageData.data[8]).toBe(7)
    expect(resource.value.value?.contentRevision).toBe(42)
    expect(resource.imageDataForLayer('normal')?.width).toBe(3)
    expect(resource.imageDataForLayer('normal')?.data[8]).toBe(128)

    expect(await resource.selectLayer('metalness_emissive_roughness')).toBe(true)
    expect(resource.value.value?.imageData.data[0]).toBe(3)
    await resource.activeTexture.value!.commit(state(9))
    expect(resource.dirty.value).toBe(true)
    const drafts = await Promise.all(
      store
        .list()
        .filter(resource => resource.kind === 'binary' && resource.dirty.value)
        .map(async resource => {
          const binary =
            resource as import('~/workbench/resources/editorResources').BinaryResource<unknown>
          return {
            path: binary.sourcePaths![0]!,
            bytes: await binary.captureDraft(),
            baseline: binary.observedDisk()
          }
        })
    )
    expect(drafts.map(draft => draft.path).sort()).toEqual([...mapBytes.keys()].sort())
    for (const draft of drafts) expect(draft.baseline).toEqual(mapBytes.get(draft.path))
    const recoveredMer = drafts.find(draft => draft.path.endsWith('stone_mer.tga'))!
    expect((await decodeImageBytes(recoveredMer.path, recoveredMer.bytes)).data[0]).toBe(9)
    await resource.save()
    expect(resource.dirty.value).toBe(false)
    expect(
      await decodeImageBytes(
        'RP/textures/blocks/stone_mer.tga',
        mapBytes.get('RP/textures/blocks/stone_mer.tga')!
      )
    ).toMatchObject({
      width: 1,
      height: 1
    })
    expect(
      (
        await decodeImageBytes(
          'RP/textures/blocks/stone_mer.tga',
          mapBytes.get('RP/textures/blocks/stone_mer.tga')!
        )
      ).data[0]
    ).toBe(9)
    resourceHandle.release()
  })

  it('loads the requested color image before texture-set metadata resolves', async () => {
    const store = new EditorResourceRegistry()
    const primaryPath = 'RP/textures/blocks/stone.tga'
    const setPath = 'RP/textures/blocks/stone.texture_set.json'
    const primaryBytes = await bytes(6)
    store.bindServices(
      editorServices({
        readText: async () =>
          JSON.stringify({
            format_version: '1.21.30',
            'minecraft:texture_set': {
              normal: 'stone_normal',
              color: 'stone'
            }
          }),
        parseTextureSet: async () => ({
          formatVersion: '1.21.30',
          layers: {
            normal: { value: 'stone_normal', kind: 'reference' },
            color: { value: 'stone', kind: 'reference' }
          },
          diagnostics: []
        }),
        readBytes: async path => (path === primaryPath ? primaryBytes : await bytes(2))
      })
    )
    const resourceHandle = acquireTextureSetResource(setPath, store, primaryPath)

    const resource = resourceHandle.resource
    expect(await resource.ensureLoaded()).toBe(true)
    expect(resource.activeLayer.value).toBe('color')
    expect(resource.value.value?.imageData.data[0]).toBe(6)
    resourceHandle.release()
  })

  it('finishes a superseded texture set edit while the new maps stay open', async () => {
    const store = new EditorResourceRegistry()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    store.bindServices(
      editorServices({
        readText: async () => '{"minecraft:texture_set":{"color":"#ffffff"}}',
        parseTextureSet: async source => {
          if (source.includes('slow')) {
            started.resolve()
            await release.promise
          }
          return textureSetFixture(source)
        }
      })
    )
    const handle = acquireTextureSetResource('RP/stone.texture_set.json', store)
    const set = handle.resource
    try {
      await set.ensureLoaded()
      const finished = vi.fn()
      const edit = set.updateTextureSetLayer('color', 'slow').then(finished)
      await started.promise
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      await set.sourceDocument.commit('{"minecraft:texture_set":{"color":"#123456"}}')
      await vi.waitFor(() => {
        expect(set.textureSetDocument.value?.layers.color?.value).toBe('#123456')
        expect(finished).toHaveBeenCalledWith(true)
      })
      await edit
    } finally {
      release.resolve()
      handle.release()
      store.clear()
    }
  })

  it('does not let a slower linked-map refresh overwrite a newer JSON edit', async () => {
    const store = new EditorResourceRegistry()
    const setPath = 'RP/textures/blocks/stone.texture_set.json'
    const primaryPath = 'RP/textures/blocks/initial.tga'
    const pendingReferences = new Map<
      string,
      (value: { resolvedPath: string; release: () => void } | null) => void
    >()
    store.bindServices(
      editorServices({
        readText: async () =>
          JSON.stringify({
            format_version: '1.21.30',
            'minecraft:texture_set': { color: 'initial' }
          }),
        parseTextureSet: async source => textureSetFixture(source, { isReference: () => true }),
        readBytes: async () => await bytes(1),
        contexts: {
          texture: {
            assetStore: {
              resolveAssetReference: vi.fn(async (reference: string) => {
                if (reference === 'initial') return { resolvedPath: primaryPath, release: vi.fn() }
                return await new Promise<{ resolvedPath: string; release: () => void } | null>(
                  resolve => {
                    pendingReferences.set(reference, resolve)
                  }
                )
              })
            } as unknown as PreviewAssetStore
          }
        }
      })
    )
    const handle = acquireTextureSetResource(setPath, store, primaryPath)

    const resource = handle.resource
    expect(await resource.ensureLoaded()).toBe(true)
    await new Promise<void>(resolve => setTimeout(resolve, 0))

    const document = resource.sourceDocument
    const sourceA = JSON.stringify({
      format_version: '1.21.30',
      'minecraft:texture_set': { color: 'slow_a' }
    })
    const sourceB = JSON.stringify({
      format_version: '1.21.30',
      'minecraft:texture_set': { color: 'fast_b' }
    })
    await document.commit(sourceA, { allowInvalid: true })
    await document.commit(sourceB, { allowInvalid: true })
    await new Promise<void>(resolve => setTimeout(resolve, 0))

    pendingReferences.get('fast_b')?.({
      resolvedPath: 'RP/textures/blocks/fast_b.tga',
      release: vi.fn()
    })
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    pendingReferences.get('slow_a')?.({
      resolvedPath: 'RP/textures/blocks/slow_a.tga',
      release: vi.fn()
    })
    await document.flush()
    await new Promise<void>(resolve => setTimeout(resolve, 0))

    expect(resource.textureSetDocument.value?.layers.color?.value).toBe('fast_b')
    expect(resource.activeTexture.value?.sourcePaths?.[0]).toBe('RP/textures/blocks/fast_b.tga')
    handle.release()
  })

  it('hydrates the shared source from external project storage', async () => {
    const store = new EditorResourceRegistry()
    const sourcePath = 'RP/textures/blocks/stone.texture_set.json'
    const source = JSON.stringify({
      format_version: '1.21.30',
      'minecraft:texture_set': {
        color: 'stone',
        metalness_emissive_roughness_subsurface: 'stone_mers'
      }
    })
    const parsedSources: string[] = []
    store.bindServices(
      editorServices({
        readText: async () => '',
        readExternalText: async () => source,
        parseTextureSet: async value => {
          parsedSources.push(value)
          return textureSetFixture(value)
        },
        readBytes: async () => await bytes(1),
        contexts: {
          texture: {
            assetStore: {
              resolveAssetReference: vi.fn(async () => null)
            } as unknown as PreviewAssetStore
          }
        }
      })
    )
    const handle = acquireTextureSetResource(sourcePath, store, 'RP/textures/blocks/stone.tga')

    const resource = handle.resource
    expect(await resource.ensureLoaded()).toBe(true)
    await resource.sourceDocument.flush()
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(resource.sourceDocument.source.value).toBe(source)
    expect(parsedSources.length).toBeGreaterThan(0)
    expect(parsedSources).not.toContain('')
    expect(
      resource.textureSetDocument.value?.layers.metalness_emissive_roughness_subsurface?.value
    ).toBe('stone_mers')
    expect(resource.sourceError.value).toBeNull()
    handle.release()
  })

  it('preserves linked-map history when selecting another map', async () => {
    const store = new EditorResourceRegistry()
    const sourcePath = 'RP/textures/blocks/stone.texture_set.json'
    const mapBytes = new Map([
      ['RP/textures/blocks/stone.tga', await bytes(1)],
      ['RP/textures/blocks/stone_normal.tga', await bytes(2)]
    ])
    const overlays: string[] = []
    store.bindServices(
      editorServices({
        readText: async () => '{}',
        parseTextureSet: async () => ({
          formatVersion: '1.21.30',
          layers: {
            color: { value: 'stone', kind: 'reference' },
            normal: { value: 'stone_normal', kind: 'reference' }
          },
          diagnostics: []
        }),
        contexts: {
          texture: {
            assetStore: {
              resolveAssetReference: vi.fn(async (reference: string) => {
                const resolvedPath =
                  reference === 'stone'
                    ? 'RP/textures/blocks/stone.tga'
                    : reference === 'stone_normal'
                      ? 'RP/textures/blocks/stone_normal.tga'
                      : null
                return resolvedPath ? { resolvedPath, release: vi.fn() } : null
              })
            } as unknown as PreviewAssetStore
          }
        },
        readBytes: async path => mapBytes.get(path)!,
        saveBytes: savesBytes(async (path, value) => {
          mapBytes.set(path, value)
        }),
        publishBinaryOverlay: path => {
          overlays.push(path)
        },
        saveText: savesText(async () => true)
      })
    )
    const resourceHandle = acquireTextureSetResource(sourcePath, store)
    const resource = resourceHandle.resource
    await resource.ensureLoaded()
    await resource.activeTexture.value!.commit(state(7))
    expect(resource.history.canUndo).toBe(true)
    const overlaysBeforeSelection = overlays.length
    await resource.selectLayer('normal')
    expect(resource.value.value?.imageData.data[0]).toBe(2)
    expect(resource.history.canUndo).toBe(true)
    expect(overlays.length).toBe(overlaysBeforeSelection)

    await resource.undo()
    expect(resource.imageDataForLayer('color')?.data[0]).toBe(1)
    expect(resource.value.value?.imageData.data[0]).toBe(2)
    expect(resource.dirty.value).toBe(false)
    await resource.redo()
    expect(resource.imageDataForLayer('color')?.data[0]).toBe(7)
    resourceHandle.release()
  })

  it('surfaces invalid JSON without blocking the requested raw image', async () => {
    const store = new EditorResourceRegistry()
    const setPath = 'RP/stone.texture_set.json'
    const primaryPath = 'RP/stone.tga'
    let source = '{'
    store.bindServices(
      editorServices({
        readText: async () => source,
        parseTextureSet: async value => {
          if (value === '{') throw new Error('Unexpected end of JSON input')
          return {
            formatVersion: '1.21.30',
            layers: { color: { value: 'stone', kind: 'reference' } },
            diagnostics: []
          }
        },
        readBytes: async () => await bytes(6),
        contexts: {
          texture: {
            assetStore: {
              resolveAssetReference: vi.fn(async () => ({
                resolvedPath: primaryPath,
                release: vi.fn()
              }))
            } as unknown as PreviewAssetStore
          }
        }
      })
    )
    const handle = acquireTextureSetResource(setPath, store, primaryPath)

    const resource = handle.resource
    expect(await resource.ensureLoaded()).toBe(true)
    await resource.sourceDocument.flush()
    expect(resource.value.value?.imageData.data[0]).toBe(6)
    expect(resource.textureSetDocument.value).toBeNull()
    expect(resource.sourceError.value).toContain('Unexpected end')
    expect(resource.layerNames.value).toEqual([])
    expect(resource.imageDataForLayer('normal')).toBeNull()

    source = JSON.stringify({
      format_version: '1.21.30',
      'minecraft:texture_set': { color: 'stone' }
    })
    await resource.sourceDocument.commit(source, { allowInvalid: true })
    await resource.sourceDocument.flush()
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(resource.textureSetDocument.value?.layers.color?.value).toBe('stone')
    expect(resource.sourceError.value).toBeNull()
    handle.release()
  })

  it('updates a texture-set field through the shared source document', async () => {
    const store = new EditorResourceRegistry(
      editorServices({
        readText: async () =>
          JSON.stringify({
            format_version: '1.21.30',
            'minecraft:texture_set': { color: 'stone', normal: '#8080ff' }
          }),
        parseTextureSet: async source => textureSetFixture(source, { fallback: {} }),
        readBytes: async () => await bytes(1),
        contexts: {
          texture: {
            assetStore: {
              resolveAssetReference: vi.fn(async () => null)
            } as unknown as PreviewAssetStore
          }
        }
      })
    )
    const handle = acquireTextureSetResource('RP/stone.texture_set.json', store)

    const resource = handle.resource
    await resource.ensureLoaded()
    await resource.sourceDocument.flush()
    expect(await resource.updateTextureSetLayer('normal', [128, 128, 255, 255])).toBe(true)
    expect(resource.sourceDocument.source.value).toContain('128')
    expect(resource.textureSetDocument.value?.layers.normal?.value).toEqual([128, 128, 255, 255])
    handle.release()
  })

  it('does not write unchanged texture-set fields on repeated updates', async () => {
    const store = new EditorResourceRegistry()
    const source = JSON.stringify({
      format_version: '1.21.30',
      'minecraft:texture_set': {
        color: 'stone',
        normal: '#aabbcc',
        heightmap: [128, 128, 128, 255]
      }
    })
    const overlays: string[] = []
    const saveText = vi.fn(async () => true)
    store.bindServices(
      editorServices({
        readText: async () => source,
        parseTextureSet: async value => textureSetFixture(value),
        publishOverlay: (_path, value) => {
          overlays.push(value.toString())
        },
        saveText: savesText(saveText),
        readBytes: async () => await bytes(1)
      })
    )
    const handle = acquireTextureSetResource('RP/stone.texture_set.json', store)

    const resource = handle.resource
    await resource.ensureLoaded()
    await resource.sourceDocument.flush()
    const document = resource.sourceDocument
    const revision = document.revision.value

    expect(sameTextureSetValue([128, 128, 255, 255], [128, 128, 255, 255])).toBe(true)
    expect(sameTextureSetValue('#ABC', '#aabbcc')).toBe(true)
    expect(await resource.updateTextureSetLayer('color', '  stone  ')).toBe(true)
    expect(await resource.updateTextureSetLayer('normal', '#AABBCC')).toBe(true)
    expect(await resource.updateTextureSetLayer('heightmap', [128, 128, 128, 255])).toBe(true)
    expect(await resource.updateTextureSetLayer('heightmap', [128, 128, 128, 255])).toBe(true)
    expect(document.revision.value).toBe(revision)
    expect(document.history.undoSize).toBe(0)
    expect(document.dirty.value).toBe(false)
    expect(resource.dirty.value).toBe(false)
    expect(overlays).toEqual([])
    expect(saveText).not.toHaveBeenCalled()

    expect(await resource.updateTextureSetLayer('normal', '#aabbdd')).toBe(true)
    expect(document.revision.value).toBeGreaterThan(revision)
    expect(document.history.undoSize).toBe(1)
    expect(document.dirty.value).toBe(true)
    expect(overlays).toHaveLength(1)
    const writesAfterChange = overlays.length

    expect(await resource.updateTextureSetLayer('normal', '#AABBDD')).toBe(true)
    expect(overlays).toHaveLength(writesAfterChange)
    expect(document.history.undoSize).toBe(1)
    handle.release()
  })
})
