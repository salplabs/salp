import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { editorServices } from '../../../test/editorServices'
import { layerFilePathFor } from '~/workbench/editor/studioFiles'
import { savesBytes, savesText } from '../../../test/savedFiles'
import { whenSettled } from '~/shared/settled'
import { afterEach, expect, it, vi } from 'vitest'
import {
  acquireTextureResource,
  acquireTextureSetResource,
  type TextureResourceState
} from './textureEditorResource'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { encodeImageBytes } from '~/shared/image/imageCodec'

const stores: EditorResourceRegistry[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.clear()
})
const state = (fill: number, contentRevision?: number): TextureResourceState => ({
  imageData: { width: 1, height: 1, data: new Uint8ClampedArray([fill, 0, 0, 255]) } as ImageData,
  contentRevision
})
async function fixture(aliases = false) {
  const store = new EditorResourceRegistry()
  stores.push(store)
  const path = 'RP/textures/stone.texture_set.json'
  const color = 'RP/textures/stone.tga'
  const normal = 'RP/textures/normal.tga'
  const other = 'RP/textures/other.tga'
  const disk = new Map<string, Uint8Array>()
  for (const [index, path] of [color, normal, other].entries())
    disk.set(path, await encodeImageBytes(path, state(index + 1).imageData))
  let source = JSON.stringify({
    format_version: '1.21.30',
    'minecraft:texture_set': { color: 'stone', normal: aliases ? 'stone' : 'normal' },
    unknown: { keep: true }
  })
  const writes: string[] = []
  const services = editorServices({
    readText: async () => source,
    readExternalText: async () => source,
    readBytes: async path => {
      const bytes = disk.get(path)
      if (!bytes) throw new Error('Missing ' + path)
      return bytes
    },
    readExternalBytes: async path => disk.get(path)!,
    saveBytes: savesBytes(async (path, bytes) => {
      writes.push(path)
      disk.set(path, bytes)
    }),
    saveText: savesText(async (_path, value) => {
      source = value
    })
  })
  store.bindServices(services)
  const handle = acquireTextureSetResource(path, store)
  expect(await handle.resource.ensureLoaded()).toBe(true)
  return {
    store,
    path,
    color,
    normal,
    services,
    handle,
    resource: handle.resource,
    disk,
    writes
  }
}

it('shares canonical pixels and chronological history across direct and set views even when pane revisions match', async () => {
  const f = await fixture()
  const direct = acquireTextureResource(f.color, f.store)
  const version = f.resource.revision.value
  await f.resource.activeTexture.value!.commit(state(7, 1))
  await direct.resource.commit(state(9, 1))
  expect(f.resource.value.value).toBe(direct.resource.value.value)
  expect(f.resource.value.value?.imageData.data[0]).toBe(9)
  expect(f.resource.revision.value).toBeGreaterThan(version)
  expect(direct.resource.history.undoSize).toBe(2)
  await f.resource.undo()
  expect(direct.resource.value.value?.imageData.data[0]).toBe(7)
  await direct.resource.undo()
  expect(f.resource.value.value?.imageData.data[0]).toBe(1)
  direct.release()
})

it('keeps grouped pixel peers alive after closing a set and reuses them on reopen', async () => {
  const f = await fixture()
  const direct = acquireTextureResource(f.color, f.store)
  expect(await f.resource.resizeAllLayers(2, 1, 'left')).toBe(true)
  f.handle.release()
  expect(f.store.forPath(f.normal).filter(resource => resource.kind === 'binary')).toHaveLength(1)
  expect(await direct.resource.undo()).toBe(true)
  const reopened = acquireTextureSetResource(f.path, f.store)
  await reopened.resource.ensureLoaded()
  expect(reopened.resource.imageDataForLayer('normal')?.width).toBe(1)
  expect(await reopened.resource.redo()).toBe(true)
  expect(direct.resource.value.value?.imageData.width).toBe(2)
  reopened.release()
  direct.release()
})

it('resizes duplicate references once without duplicate reservations or histories', async () => {
  const f = await fixture(true)
  expect(await f.resource.resizeAllLayers(2, 1)).toBe(true)
  expect(f.resource.history.undoSize).toBe(1)
  expect(f.store.list().filter(resource => resource.kind === 'binary')).toHaveLength(1)
  expect(await f.resource.undo()).toBe(true)
  expect(f.resource.imageDataForLayer('normal')?.width).toBe(1)
})

it('undoes a resize of all layers in one texture while another has a newer edit', async () => {
  const f = await fixture()
  const color = acquireTextureResource(f.color, f.store)
  const normal = acquireTextureResource(f.normal, f.store)
  await f.resource.resizeAllLayers(2, 1)
  await normal.resource.commit(state(8))
  const widths = () => [color, normal].map(({ resource }) => resource.value.value?.imageData.width)
  expect(await color.resource.undo()).toBe(true)
  expect(normal.resource.value.value?.imageData.data[0]).toBe(8)
  expect(await normal.resource.undo()).toBe(true)
  expect(widths()).toEqual([1, 2])
  expect(await normal.resource.undo()).toBe(true)
  expect(widths()).toEqual([1, 1])
  color.release()
  normal.release()
})

it('retains detached dirty maps for canonical save/recovery and preserves unknown JSON when changing references', async () => {
  const f = await fixture()
  await f.resource.selectLayer('normal')
  await f.resource.activeTexture.value!.commit(state(8))
  expect(await f.resource.updateTextureSetLayer('normal', 'other')).toBe(true)
  await whenSettled()
  expect(f.resource.sourceDocument.source.value).toContain('"unknown":{"keep":true}')
  expect(f.resource.imageDataForLayer('normal')?.data[0]).toBe(3)
  const detached = f.store.forPath(f.normal).find(resource => resource.kind === 'binary')!
  expect(detached.dirty.value).toBe(true)
  expect(f.resource.sourcePaths).toContain(f.normal)
  await f.store.saveAll()
  expect(f.writes.filter(path => path === f.normal)).toHaveLength(1)
  expect(f.resource.dirty.value).toBe(false)
})

it('reflects canonical external conflicts in a set without overwriting shared dirty pixels', async () => {
  const f = await fixture()
  const direct = acquireTextureResource(f.color, f.store)
  await direct.resource.commit(state(8))
  const external = await encodeImageBytes(f.color, state(9).imageData)
  expect(await direct.resource.applyExternal(external)).toBe('conflict')
  expect(f.resource.conflict.value).toBe(true)
  expect(f.resource.value.value?.imageData.data[0]).toBe(8)
  await direct.resource.resolveConflict(false)
  expect(f.resource.conflict.value).toBe(false)
  direct.release()
})

it('preserves dirty canonical textures and their save path across rename and reopen', async () => {
  const f = await fixture()
  const direct = acquireTextureResource(f.color, f.store)
  await direct.resource.commit(state(8))
  const renamed = 'RP/moved/stone.tga'
  for (const [path, bytes] of [...f.disk]) {
    f.disk.delete(path)
    f.disk.set(path.replace('RP/textures/', 'RP/moved/'), bytes)
  }
  f.store.moveFiles(new WorkspaceMove('RP/textures', 'RP/moved'))
  const reopened = acquireTextureResource(renamed, f.store)
  expect(reopened.resource).toBe(direct.resource)
  expect(f.resource.value.value?.imageData.data[0]).toBe(8)
  expect(await f.resource.save()).toBe(true)
  expect(f.writes).toEqual([renamed])
  reopened.release()
  direct.release()
})

it('rejects a resize prepared against maps replaced by a newer source edit', async () => {
  const f = await fixture()
  const direct = acquireTextureResource(f.normal, f.store)
  const reserve = direct.resource.reserveTransaction
  let release!: () => void
  let waiting!: () => void
  const held = new Promise<void>(resolve => {
    waiting = resolve
  })
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  vi.spyOn(direct.resource, 'reserveTransaction').mockImplementationOnce(() => {
    const reservation = reserve()
    return {
      ...reservation,
      ready: reservation.ready.then(async () => {
        waiting()
        await gate
      })
    }
  })
  const resizing = f.resource.resizeAllLayers(2, 1)
  await held
  expect(await f.resource.updateTextureSetLayer('normal', 'other')).toBe(true)
  await whenSettled()
  release()
  expect(await resizing).toBe(false)
  expect(f.resource.imageDataForLayer('normal')?.width).toBe(1)
  expect(direct.resource.value.value?.imageData.width).toBe(1)
  direct.release()
})

it('does not reacquire image handles after a set closes during metadata loading', async () => {
  const store = new EditorResourceRegistry()
  stores.push(store)
  let finish!: () => void
  const pending = new Promise<void>(resolve => {
    finish = resolve
  })
  store.bindServices(
    editorServices({
      readText: async () => '{"minecraft:texture_set":{"color":"stone"}}',
      readBytes: async () => encodeImageBytes('RP/stone.tga', state(1).imageData),
      parseTextureSet: async () => {
        await pending
        return {
          formatVersion: '1.21.30',
          layers: { color: { value: 'stone', kind: 'reference' } },
          diagnostics: []
        }
      }
    })
  )
  const handle = acquireTextureSetResource('RP/stone.texture_set.json', store, 'RP/stone.tga')
  const loading = handle.resource.selectLayer('color')
  handle.release()
  finish()
  expect(await loading).toBe(false)
  expect(store.list()).toEqual([])
})

it('moves the rejected layers of a renamed texture to the trash', async () => {
  const store = new EditorResourceRegistry()
  stores.push(store)
  const deleteFile = vi.fn(async () => {})
  store.bindServices(editorServices({ readExternalText: async () => 'layers', deleteFile }))
  const texture = acquireTextureResource('RP/textures/a.tga', store).resource
  texture.setRejectedLayers({ reason: 'invalid', source: 'layers' })
  await whenSettled()
  store.moveFiles(new WorkspaceMove('RP/textures', 'RP/moved'))
  await texture.trashRejectedLayers(texture.rejectedLayers()!)
  expect(deleteFile).toHaveBeenCalledExactlyOnceWith(layerFilePathFor('RP/moved/a.tga'))
  await whenSettled()
  expect(texture.rejectedLayers()).toBeNull()
})

it('saves the original map and its flipbook after switching to another map', async () => {
  const f = await fixture()
  const color = f.resource.activeTexture.value!
  const sidecar = color.setFlipbookDocument('RP/textures/flipbook_textures.json')!
  await sidecar.flush()
  await sidecar.commit('[{"atlas_tile":"stone"}]', { allowInvalid: true })
  await color.commit(state(7))
  expect(await f.resource.selectLayer('normal')).toBe(true)
  expect(await f.resource.save()).toBe(true)
  expect(f.writes).toEqual([f.color])
  expect(sidecar.snapshot().source).toBe('[{"atlas_tile":"stone"}]')
  expect(sidecar.snapshot().dirty).toBe(false)
  expect(f.resource.hasUnsavedChangesNow()).toBe(false)
})
