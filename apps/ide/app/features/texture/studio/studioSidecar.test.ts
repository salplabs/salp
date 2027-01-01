import { editorServices } from '../../../../test/editorServices'
import { savesBytes, savesText } from '../../../../test/savedFiles'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { createRoot, flush as flushSignals } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import {
  applySpriteEdit,
  createSprite,
  decodeLayerFile,
  encodeLayerFile,
  TiledImage,
  packRgba,
  spriteToStrip
} from '@salplabs/editor-texture/sprite'
import { layerFilePathFor } from '~/workbench/editor/studioFiles'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { decodeImageBytes, encodeImageBytes } from '~/shared/image/imageCodec'
import { acquireTextureResource } from '../textureEditorResource'
import { createTextureStudio } from './createTextureStudio'
import { commitSidecar } from './studioLayerWriter'
import { createStudioDocument } from './studioDocument'

function image(fill: number): ImageData {
  return { width: 1, height: 1, data: new Uint8ClampedArray([fill, 0, 0, 255]) } as ImageData
}
const state = (fill: number) => ({
  imageData: image(fill)
})

async function open() {
  const store = new EditorResourceRegistry()
  const layersPath = 'RP/textures/cow.png.layers'
  store.bindServices(
    editorServices({
      readText: async path => (path === layersPath ? '{"v":1}' : ''),
      parseJsonc: async source => JSON.parse(source),
      saveText: savesText(async () => true)
    })
  )
  const texture = acquireTextureResource('RP/textures/cow.tga', store)
  await texture.resource.load(await encodeImageBytes('RP/textures/cow.tga', image(1)))
  const layers = texture.resource.setLayerDocument(layersPath)!
  await layers.flush()
  return { texture, layers }
}

/** A studio on a 4×4 texture, with text files read from and saved to `disk`. */
async function openStudio(
  disk: Map<string, string>,
  data = new Uint8ClampedArray(4 * 4 * 4).fill(255)
) {
  const store = new EditorResourceRegistry()
  const path = 'RP/textures/blocks/stone.tga'
  const layersPath = layerFilePathFor(path)
  const savedTexts: Array<{ path: string; source: string }> = []
  const baseImage = {
    width: 4,
    height: 4,
    data
  } as ImageData
  const initialBytes = await encodeImageBytes(path, baseImage)
  let savedBytes = initialBytes

  store.bindServices(
    editorServices({
      readBytes: async () => savedBytes,
      readExternalBytes: async () => savedBytes,
      saveBytes: savesBytes(async (_p, bytes) => {
        savedBytes = new Uint8Array(bytes)
        return true
      }),
      readText: async target => {
        const value = disk.get(target)
        if (value === undefined) {
          const err = new Error('ENOENT') as Error & { code?: string }
          err.code = 'ENOENT'
          throw err
        }
        return value
      },
      readExternalText: async target => disk.get(target)!,
      saveText: savesText(async (target, source) => {
        disk.set(target, source)
        savedTexts.push({ path: target, source })
        return true
      }),
      parseJsonc: async source => JSON.parse(source)
    })
  )
  const texture = acquireTextureResource(path, store)

  let stopRoot = () => {}
  let studioDoc!: ReturnType<typeof createStudioDocument>
  createRoot(dispose => {
    stopRoot = dispose
    studioDoc = createStudioDocument({
      path: () => path,
      context: () =>
        ({
          readBytes: async () => savedBytes,
          readText: async (target: string) => {
            const value = disk.get(target)
            if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
            return value
          },
          parseJsonc: async (source: string) => JSON.parse(source)
        }) as never,
      resource: () => texture.resource,
      replaced: () => {},
      changed: () => {},
      settle: () => {}
    })
  })
  flushSignals()

  await vi.waitFor(() => {
    flushSignals()
    expect(studioDoc.loading()).toBe(false)
    expect(studioDoc.document()).not.toBeNull()
  })
  return { layersPath, savedTexts, texture, studioDoc, stopRoot: () => stopRoot() }
}

describe('studio side files', () => {
  it('hands pending layers to recovery before it lists unsaved files', async () => {
    const { texture, studioDoc, stopRoot } = await openStudio(new Map())
    try {
      const doc = studioDoc.document()!
      studioDoc.commit(doc.apply({ kind: 'addLayer', name: 'Detail' })!)
      if (studioDoc.hasPendingEdits?.()) await studioDoc.flush()
      expect(texture.resource.layerDocument.value?.snapshot().source).toContain('Detail')
      expect(studioDoc.hasPendingEdits()).toBe(false)
    } finally {
      studioDoc.dispose()
      stopRoot()
      texture.release()
    }
  })

  it('saves the last layer edit after the pane closes before the debounce', async () => {
    const disk = new Map<string, string>()
    const { texture, studioDoc, layersPath, stopRoot } = await openStudio(disk)
    const doc = studioDoc.document()!
    studioDoc.commit(doc.apply({ kind: 'addLayer', name: 'Detail' })!)
    studioDoc.dispose()
    stopRoot()
    try {
      expect(await texture.resource.save()).toBe(true)
      const restored = await decodeLayerFile(disk.get(layersPath)!, spriteToStrip(doc.sprite))
      expect(restored?.layers.map(layer => layer.name)).toEqual(['Layer 1', 'Detail'])
    } finally {
      texture.release()
    }
  })

  it('is clean after undo rewrites the side file to its saved text', async () => {
    const { texture, layers } = await open()
    await texture.resource.commit(state(2))
    await commitSidecar(layers, '{"v":2}')
    expect(texture.resource.dirty.value).toBe(true)

    await texture.resource.undo()
    await commitSidecar(layers, '{"v":1}')

    expect(layers.dirty.value).toBe(false)
    expect(texture.resource.dirty.value).toBe(false)
    texture.release()
  })

  it('stays unsaved while the side file differs from disk', async () => {
    const { texture, layers } = await open()
    await commitSidecar(layers, '{"v":2}')
    expect(layers.dirty.value).toBe(true)
    texture.release()
  })

  it('keeps a recovered side file unsaved even when its text matches disk', async () => {
    const { texture, layers } = await open()
    await layers.restoreDraft!('{"v":3}', '{"v":1}', '{"v":1}')
    await commitSidecar(layers, '{"v":1}')
    expect(layers.dirty.value).toBe(true)
    texture.release()
  })

  it.each([false, true])('charges a resize only if published (%s)', async published => {
    const { texture, studioDoc, stopRoot } = await openStudio(new Map())
    try {
      const doc = studioDoc.document()!
      Object.defineProperty(doc, 'byteBudget', { value: 4096 })
      studioDoc.commit(doc.apply({ kind: 'rotate', turns: 1 })!)
      await studioDoc.flush()
      flushSignals()
      const resized = await studioDoc.resizeAlongside(
        8,
        8,
        { x: 0, y: 0 },
        [0, 0, 0, 0],
        async ({ imageData, contentRevision }) => {
          if (published)
            await texture.resource.commit({
              ...texture.resource.value.value!,
              imageData,
              contentRevision
            })
          return false // A different map in the texture set failed.
        }
      )
      flushSignals()
      expect(resized).toBe(published)
      expect(doc.sprite.width).toBe(published ? 8 : 4)
      expect.soft(doc.canUndo).toBe(true)
      expect(await texture.resource.undo()).toBe(true)
      flushSignals()
      expect(studioDoc.document()!.sprite.width).toBe(4)
      expect(await texture.resource.undo()).toBe(false)
    } finally {
      studioDoc.dispose()
      stopRoot()
      texture.release()
    }
  })

  it('follows undo after a failed resize that overlapped a pending layer edit', async () => {
    const { texture, studioDoc, stopRoot } = await openStudio(new Map())
    try {
      const doc = studioDoc.document()!
      studioDoc.commit(doc.apply({ kind: 'addLayer', name: 'Detail' })!)
      await studioDoc.flush()
      flushSignals()
      studioDoc.commit(doc.apply({ kind: 'addLayer', name: 'Highlight' })!)
      const resized = await studioDoc.resizeAlongside(
        8,
        8,
        { x: 0, y: 0 },
        [0, 0, 0, 0],
        async () => {
          await texture.resource.flush()
          flushSignals()
          return false
        }
      )
      expect(resized).toBe(false)
      expect(await texture.resource.undo()).toBe(true)
      flushSignals()
      await studioDoc.flush()
      expect(studioDoc.document()!.sprite.layers.map(layer => layer.name)).toEqual([
        'Layer 1',
        'Detail'
      ])
    } finally {
      studioDoc.dispose()
      stopRoot()
      texture.release()
    }
  })

  it('keeps unsaved layers when undo reaches the structural history budget', async () => {
    const { texture, studioDoc, stopRoot } = await openStudio(new Map())
    try {
      const doc = studioDoc.document()!
      // Use the ordinary document with room for one rotation of two small layers.
      Object.defineProperty(doc, 'byteBudget', { value: 8192 })
      studioDoc.commit(doc.apply({ kind: 'duplicateLayer', layerId: 'l1' })!)
      studioDoc.commit(doc.apply({ kind: 'rotate', turns: 1 })!)
      studioDoc.commit(doc.apply({ kind: 'rotate', turns: 1 })!)
      await studioDoc.flush()
      expect(await texture.resource.undo()).toBe(true)
      flushSignals()
      await studioDoc.flush()
      expect.soft(await texture.resource.undo()).toBe(false)
      flushSignals()
      await studioDoc.flush()
      expect(texture.resource.dirty.value).toBe(true)
      expect(studioDoc.document()!.sprite.layers).toHaveLength(2)
    } finally {
      studioDoc.dispose()
      stopRoot()
      texture.release()
    }
  })

  it('keeps animation tags across undo and redo when the flat texture cleared hidden RGB', async () => {
    const path = 'RP/textures/blocks/stone.tga'
    const pixels = new Uint8ClampedArray(4 * 4 * 4)
    pixels.set([200, 10, 20, 0])
    const sprite = applySpriteEdit(createSprite(4, 4, [TiledImage.fromRgba(4, 4, pixels)]), {
      kind: 'setTags',
      tags: [{ name: 'idle', from: 0, to: 0, direction: 'forward' }]
    })!
    const disk = new Map([[layerFilePathFor(path), await encodeLayerFile(sprite, path)]])
    const { texture, studioDoc, stopRoot } = await openStudio(
      disk,
      new Uint8ClampedArray(pixels.length)
    )
    try {
      const doc = studioDoc.document()!
      expect(doc.sprite.tags).toEqual(sprite.tags)
      const stroke = doc.begin('Paint')
      stroke
        .pixels(doc.sprite.layers[0]!.id, doc.sprite.frames[0]!.id)!
        .set(1, 1, packRgba(1, 2, 3))
      studioDoc.commit(stroke.commit()!)
      await studioDoc.flush()
      flushSignals()
      expect(await texture.resource.undo()).toBe(true)
      flushSignals()
      expect(await texture.resource.redo()).toBe(true)
      flushSignals()
      expect(studioDoc.document()!.sprite.tags).toEqual(sprite.tags)
    } finally {
      studioDoc.dispose()
      stopRoot()
      texture.release()
    }
  })

  it.each([false, true])(
    'keeps hidden RGB erased after reverting to a later save (layered: %s)',
    async layered => {
      const pixels = new Uint8ClampedArray(4 * 4 * 4)
      pixels.set([200, 10, 20, 0])
      const disk = new Map<string, string>()
      let flat = pixels
      if (layered) {
        const path = 'RP/textures/blocks/stone.tga'
        const sprite = applySpriteEdit(createSprite(4, 4, [TiledImage.fromRgba(4, 4, pixels)]), {
          kind: 'addLayer',
          name: 'Cover'
        })!
        const covered = applySpriteEdit(sprite, {
          kind: 'setCel',
          layerId: sprite.layers[1]!.id,
          frameId: 'f1',
          image: TiledImage.fromRgba(4, 4, new Uint8ClampedArray(pixels.length).fill(255))
        })!
        disk.set(layerFilePathFor(path), await encodeLayerFile(covered, path))
        flat = new Uint8ClampedArray(spriteToStrip(covered).rgba)
      }
      const { texture, studioDoc, stopRoot } = await openStudio(disk, flat)
      try {
        const doc = studioDoc.document()!
        const erase = doc.begin('Erase')
        erase.pixels(doc.sprite.layers[0]!.id, 'f1')!.set(0, 0, 0)
        studioDoc.commit(erase.commit()!)
        await studioDoc.flush()
        expect(await texture.resource.save()).toBe(true)
        const paint = doc.begin('Paint')
        paint.pixels(doc.sprite.layers.at(-1)!.id, 'f1')!.set(1, 1, packRgba(1, 2, 3))
        studioDoc.commit(paint.commit()!)
        await studioDoc.flush()
        expect(await texture.resource.revert()).toBe(true)
        flushSignals()
        await studioDoc.flush()
        expect(texture.resource.value.value!.imageData.data[0]).toBe(layered ? 255 : 0)
        if (layered)
          await vi.waitFor(() => {
            flushSignals()
            expect(studioDoc.document()!.sprite.layers).toHaveLength(2)
          })
        const reverted = studioDoc.document()!
        studioDoc.commit(
          reverted.apply(
            layered
              ? {
                  kind: 'updateLayer',
                  layerId: reverted.sprite.layers[1]!.id,
                  props: { visible: false }
                }
              : { kind: 'addLayer', name: 'Detail' }
          )!
        )
        await studioDoc.flush()
        expect(texture.resource.value.value!.imageData.data[0]).toBe(0)
      } finally {
        studioDoc.dispose()
        stopRoot()
        texture.release()
      }
    }
  )

  it('coalesces rapid layer writes, flushes eagerly on save, and cancels on revert', async () => {
    const disk = new Map<string, string>()
    const { layersPath, savedTexts, texture, studioDoc, stopRoot } = await openStudio(disk)

    const doc = studioDoc.document()!
    // Add a second layer and paint two rapid strokes; debouncing defers sidecar encoding.
    const added = doc.apply({ kind: 'addLayer', name: 'Detail' })!
    studioDoc.commit(added)
    const topId = doc.sprite.layers[1]!.id

    const g1 = doc.begin('Stroke 1')
    g1.pixels(topId, 'f1')!.set(0, 0, packRgba(10, 20, 30, 255))
    studioDoc.commit(g1.commit()!)

    const g2 = doc.begin('Stroke 2')
    g2.pixels(topId, 'f1')!.set(3, 3, packRgba(40, 50, 60, 255))
    studioDoc.commit(g2.commit()!)

    // Layer document has not been eagerly encoded yet before debounce/save.
    expect(texture.resource.layerDocument.value).toBeNull()

    // Saving the texture flushes the pending layer write and persists the .layers file.
    expect(await texture.resource.save()).toBe(true)
    expect(savedTexts.some(entry => entry.path === layersPath)).toBe(true)
    const decoded = await decodeLayerFile(disk.get(layersPath)!, spriteToStrip(doc.sprite))
    expect(decoded?.layers.map(layer => layer.name)).toEqual(['Layer 1', 'Detail'])
    expect(texture.resource.value.value!.imageData.data).toEqual(spriteToStrip(doc.sprite).rgba)

    // Another stroke queued in the debounce timer is cancelled cleanly on revert.
    const savedLayerText = disk.get(layersPath)!
    const g3 = doc.begin('Stroke 3')
    g3.pixels(topId, 'f1')!.set(1, 1, packRgba(200, 100, 50, 255))
    studioDoc.commit(g3.commit()!)
    expect(await texture.resource.revert()).toBe(true)
    await studioDoc.flush()
    expect(texture.resource.layerDocument.value?.read().source).toBe(savedLayerText)
    expect(texture.resource.dirty.value).toBe(false)

    studioDoc.dispose()
    stopRoot()
    texture.release()
  })

  it('is clean after undo to layers loaded from an older format', async () => {
    const pixels = new Uint8Array(4 * 4 * 4).fill(255)
    const cel = new Blob([pixels]).stream().pipeThrough(new CompressionStream('deflate-raw'))
    const encoded = Buffer.from(await new Response(cel).arrayBuffer()).toString('base64')
    const loaded = JSON.stringify({
      format: 'salp.texture.layers',
      version: 1,
      texture: 'x',
      width: 4,
      height: 4,
      frames: 1,
      layers: [
        { name: 'Base', cels: [encoded] },
        { name: 'Detail', cels: [null] }
      ],
      tags: []
    })
    const disk = new Map([[layerFilePathFor('RP/textures/blocks/stone.tga'), loaded]])
    const { texture, studioDoc, stopRoot } = await openStudio(disk)
    const doc = studioDoc.document()!
    expect(doc.sprite.layers.map(layer => layer.name)).toEqual(['Base', 'Detail'])
    await texture.resource.layerDocument.value!.flush()

    const gesture = doc.begin('Stroke')
    gesture.pixels(doc.sprite.layers[1]!.id, 'f1')!.set(2, 2, packRgba(1, 2, 3, 255))
    studioDoc.commit(gesture.commit()!)
    await studioDoc.flush()
    const layers = texture.resource.layerDocument.value!
    expect(layers.read().source).not.toBe(loaded)
    expect(layers.read().source).toContain('"version": 2')

    await texture.resource.undo()
    flushSignals()
    await studioDoc.flush()
    expect(layers.read().source).toBe(loaded)
    expect(texture.resource.dirty.value).toBe(false)

    studioDoc.dispose()
    stopRoot()
    texture.release()
  })

  it.each(['stale', 'malformed', 'unreadable'])(
    'allows flat painting but blocks layer edits when the layer file is %s',
    async problem => {
      const path = 'RP/textures/blocks/stone.tga'
      const layers = layerFilePathFor(path)
      const pixels = new Uint8Array(image(problem === 'stale' ? 100 : 255).data)
      const sprite = createSprite(1, 1, [TiledImage.fromRgba(1, 1, pixels)])
      const layered = applySpriteEdit(sprite, { kind: 'addLayer', name: 'Detail' })!
      const original = problem === 'malformed' ? '{"layers":' : await encodeLayerFile(layered, path)
      const disk = new Map([[layers, original]])
      let bytes = await encodeImageBytes(path, image(255))
      let unreadable = problem === 'unreadable'
      const readText = async (target: string) => {
        if (target === layers && unreadable) {
          unreadable = false
          throw Object.assign(new Error('Permission denied'), { code: 'EACCES' })
        }
        return disk.get(target) ?? ''
      }
      const store = new EditorResourceRegistry()
      const deleteFile = vi.fn(async (target: string) => {
        disk.delete(target)
      })
      store.bindServices(
        editorServices({
          readBytes: async () => bytes,
          readExternalBytes: async () => bytes,
          saveBytes: savesBytes(async (_, next) => {
            bytes = new Uint8Array(next)
            return true
          }),
          deleteFile,
          readText,
          readExternalText: async target => disk.get(target)!,
          saveText: savesText(async (target, source) => {
            disk.set(target, source)
            return true
          })
        })
      )
      const texture = acquireTextureResource(path, store)
      const { studio, stop } = createRoot(stop => ({
        stop,
        studio: createTextureStudio({
          isShown: () => true,
          path: () => path,
          context: () => ({ readText, readBytes: async () => bytes }) as never,
          resource: () => texture.resource
        })
      }))
      try {
        await vi.waitFor(() => {
          flushSignals()
          expect(studio.loading()).toBe(false)
          expect(studio.document()).not.toBeNull()
        })
        const issue = texture.resource.rejectedLayers()!
        expect(issue.reason).toBe(
          problem === 'stale' ? 'mismatch' : problem === 'malformed' ? 'invalid' : 'unreadable'
        )
        studio.commands.selectAll()
        flushSignals()
        studio.commands.fillSelection()
        expect(await texture.resource.save()).toBe(true)
        expect((await decodeImageBytes(path, bytes)).data[0]).toBe(0)
        expect(disk.get(layers)).toBe(original)

        expect.soft(studio.commands.commitLayer('l1', { locked: true }, 'Lock')).toBe(false)
        expect.soft(studio.layers()[0]?.locked).toBe(false)
        studio.commands.addLayer()
        flushSignals()
        expect.soft(studio.layers()).toHaveLength(1)
        await texture.resource.save()
        expect(disk.get(layers)).toBe(original)

        if (problem === 'stale') {
          disk.set(layers, 'changed after load')
          await texture.resource.trashRejectedLayers(issue)
          flushSignals()
          expect(deleteFile).not.toHaveBeenCalled()
          expect(texture.resource.rejectedLayers()?.failed).toBe(true)
          expect(disk.get(layers)).toBe('changed after load')
        }
      } finally {
        studio.dispose()
        stop()
        texture.release()
        store.clear()
      }
    }
  )

  it.each(['valid', 'invalid', 'reload'])(
    'respects the layer file after an interrupted read (%s)',
    async kind => {
      const path = 'RP/textures/blocks/stone.tga'
      const layers = layerFilePathFor(path)
      const bytes = await encodeImageBytes(path, image(255))
      const store = new EditorResourceRegistry(editorServices({ readBytes: async () => bytes }))
      const texture = acquireTextureResource(path, store)
      let finish!: (value: string) => void
      const slow = new Promise<string>(resolve => {
        finish = resolve
      })
      const base = createSprite(1, 1, [TiledImage.fromRgba(1, 1, image(255).data)])
      const sprite = applySpriteEdit(base, { kind: 'addLayer', name: 'Detail' })!
      const saved = kind === 'invalid' ? '{' : await encodeLayerFile(sprite, path)
      const readLayers = vi.fn(async () => saved).mockImplementationOnce(() => slow)
      const context = {
        readBytes: async () => bytes,
        readText: async (target: string) => (target === layers ? readLayers() : '')
      }
      const mount = () =>
        createRoot(stop => ({
          stop,
          studio: createTextureStudio({
            isShown: () => true,
            path: () => path,
            context: () => context,
            resource: () => texture.resource
          })
        }))
      let pane = mount()
      try {
        await vi.waitFor(() => {
          flushSignals()
          expect(readLayers).toHaveBeenCalled()
        })
        if (kind === 'reload') {
          await texture.resource.load(await encodeImageBytes(path, image(100)))
          flushSignals()
        } else {
          pane.studio.dispose()
          pane.stop()
          pane = mount()
        }
        finish(saved)
        await vi.waitFor(() => {
          flushSignals()
          expect(pane.studio.loading()).toBe(false)
        })
        if (kind === 'valid') {
          expect(pane.studio.layers().map(layer => layer.name)).toContain('Detail')
          expect(pane.studio.layers()).toHaveLength(2)
        } else {
          if (kind === 'reload') {
            expect
              .soft(pane.studio.sprite() && spriteToStrip(pane.studio.sprite()!).rgba[0])
              .toBe(100)
          }
          pane.studio.commands.addLayer()
          flushSignals()
          expect(pane.studio.layers()).toHaveLength(1)
        }
      } finally {
        finish(saved)
        pane.studio.dispose()
        pane.stop()
        texture.release()
        store.clear()
      }
    }
  )

  it.each(['remount', 'second reload', 'revert'])(
    'checks the latest layer file after a %s during editing',
    async kind => {
      const path = 'RP/textures/stone.tga'
      const layers = layerFilePathFor(path)
      let bytes = await encodeImageBytes(path, image(255))
      const store = new EditorResourceRegistry()
      const missing = async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      store.bindServices(
        editorServices({
          readBytes: async () => bytes,
          readExternalBytes: async () => bytes,
          readExternalText: missing,
          saveBytes: savesBytes(async (_, saved) => {
            bytes = new Uint8Array(saved)
            return true
          })
        })
      )
      const texture = acquireTextureResource(path, store)
      let finish!: (value: string) => void
      const slow = new Promise<string>(resolve => {
        finish = resolve
      })
      const readLayers = vi.fn(
        async () => texture.resource.layerDocument.value?.read().source ?? missing()
      )
      const mount = () =>
        createRoot(stop => ({
          stop,
          studio: createTextureStudio({
            isShown: () => true,
            path: () => path,
            context: () => ({
              readBytes: async () => bytes,
              readText: async (target: string) => (target === layers ? readLayers() : '')
            }),
            resource: () => texture.resource
          })
        }))
      let pane = mount()
      const ready = () =>
        vi.waitFor(() => {
          flushSignals()
          expect(pane.studio.loading()).toBe(false)
          expect(pane.studio.document()).not.toBeNull()
        })
      try {
        await ready()
        pane.studio.dispose()
        pane.stop()
        pane = mount()
        await ready()
        pane.studio.commands.selectAll()
        flushSignals()
        pane.studio.commands.fillSelection()
        expect(await texture.resource.save()).toBe(true)
        flushSignals()
        if (kind === 'revert') {
          pane.studio.commands.addLayer()
          await texture.resource.flush()
          flushSignals()
          expect(texture.resource.layerDocument.value?.read().source).toContain('layers')
          expect(await texture.resource.revert()).toBe(true)
        } else {
          readLayers.mockImplementationOnce(() => slow).mockResolvedValue('{')
          await texture.resource.load(await encodeImageBytes(path, image(100)))
          flushSignals()
          if (kind === 'remount') {
            pane.studio.dispose()
            pane.stop()
            pane = mount()
          } else {
            await texture.resource.load(await encodeImageBytes(path, image(50)))
            flushSignals()
          }
        }
        finish('{')
        await ready()
        await texture.resource.flush()
        flushSignals()
        pane.studio.commands.addLayer()
        flushSignals()
        if (kind === 'revert') {
          expect(pane.studio.layers()).toHaveLength(2)
        } else {
          expect
            .soft(spriteToStrip(pane.studio.sprite()!).rgba[0])
            .toBe(kind === 'remount' ? 100 : 50)
          expect(pane.studio.layers()).toHaveLength(1)
          expect(texture.resource.rejectedLayers()?.reason).toBe('invalid')
        }
      } finally {
        finish('{')
        pane.studio.dispose()
        pane.stop()
        texture.release()
        store.clear()
      }
    }
  )

  it.each(['loose', 'directory'])('does not trash a %s path as a layer file', async kind => {
    const path = kind === 'loose' ? '__opened__/id/stone.tga' : 'RP/textures/stone.tga'
    const bytes = await encodeImageBytes(path, image(255))
    const readText = async () => {
      throw new Error(kind === 'loose' ? 'File is not open' : 'EISDIR')
    }
    const deleteFile = vi.fn(async () => {})
    const context = { readBytes: async () => bytes, readText }
    const store = new EditorResourceRegistry(
      editorServices({
        ...context,
        deleteFile,
        readExternalText: readText
      })
    )
    const texture = acquireTextureResource(path, store)
    const { studio, stop } = createRoot(stop => ({
      stop,
      studio: createTextureStudio({
        isShown: () => true,
        path: () => path,
        context: () => context,
        resource: () => texture.resource
      })
    }))
    try {
      await vi.waitFor(() => {
        flushSignals()
        expect(studio.loading()).toBe(false)
      })
      const issue = texture.resource.rejectedLayers()
      if (kind === 'loose') {
        expect(issue).toBeNull()
        studio.commands.addLayer()
        flushSignals()
        expect(studio.layers()).toHaveLength(1)
      } else {
        expect(issue?.reason).toBe('unreadable')
        await texture.resource.trashRejectedLayers(issue!)
        flushSignals()
        expect(deleteFile).not.toHaveBeenCalled()
        expect(texture.resource.rejectedLayers()?.failed).toBe(true)
      }
    } finally {
      studio.dispose()
      stop()
      texture.release()
      store.clear()
    }
  })

  it('frees each closed studio, while the texture keeps its layers and undo steps', async () => {
    setFlagsFromString('--expose_gc')
    const collectGarbage = runInNewContext('gc') as () => void
    const path = 'RP/textures/stone.tga'
    const bytes = await encodeImageBytes(path, image(255))
    const context = {
      readBytes: async () => bytes,
      readText: async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
    }
    const store = new EditorResourceRegistry(editorServices(context))
    store.bindServices(editorServices(context))
    const texture = acquireTextureResource(path, store)
    /** The document that the studio showed, and what stands for all that a studio holds. */
    async function openAndClose() {
      const view = { isShown: true }
      const { studio, stop } = createRoot(stop => ({
        stop,
        studio: createTextureStudio({
          isShown: () => view.isShown,
          path: () => path,
          context: () => context,
          resource: () => texture.resource
        })
      }))
      await vi.waitFor(() => {
        flushSignals()
        expect(studio.loading()).toBe(false)
      })
      const document = studio.document()
      studio.dispose()
      stop()
      flushSignals()
      return { document, view: new WeakRef(view) }
    }
    try {
      const closed: Awaited<ReturnType<typeof openAndClose>>[] = []
      for (let opened = 0; opened < 4; opened++) closed.push(await openAndClose())
      expect(new Set(closed.map(({ document }) => document)).size).toBe(1)
      await vi.waitFor(() => {
        collectGarbage()
        expect(closed.filter(({ view }) => view.deref())).toHaveLength(0)
      })
    } finally {
      texture.release()
      store.clear()
    }
  })
})
