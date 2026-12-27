import {
  resourceOwnershipContract,
  type ResourceOwnershipFixture
} from '../../../test/resourceOwnershipContract'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import {
  acquireTextureResource,
  type TextureResourceState
} from '~/features/texture/textureEditorResource'
import { acquireModelResource, type ModelResourceState } from '~/features/model/modelEditorResource'
import { decodeImageBytes, encodeImageBytes } from '~/shared/image/imageCodec'
import { createDocumentResource } from './documentResource'
import { EditorResourceRegistry, type EditorResourceHandle } from './editorResourceStore'
import type { AnyEditorResource, DocumentResource } from './editorResources'

function paneFactory<T extends AnyEditorResource>(acquire: () => EditorResourceHandle<T>) {
  return () => {
    const owner = createLifetime(null),
      handle = owner.run(acquire)
    let disposed = false
    return {
      resource: handle.resource,
      dispose() {
        if (disposed) return
        disposed = true
        handle.release()
        owner.dispose()
      }
    }
  }
}

function resourceActions<
  T extends AnyEditorResource & Pick<ResourceOwnershipFixture, 'save' | 'undo' | 'redo'>
>(
  handle: EditorResourceHandle<T>,
  acquire: () => EditorResourceHandle<T>,
  store: EditorResourceRegistry
) {
  const { resource } = handle
  return {
    resource,
    save: resource.save,
    undo: resource.undo,
    redo: resource.redo,
    retire: () => resource.close!(),
    openPane: paneFactory(acquire),
    dispose() {
      handle.release()
      store.clear()
    }
  }
}

resourceOwnershipContract('Text resource/session conformance', async () => {
  const store = new EditorResourceRegistry(),
    writes: number[] = []
  const acquire = () =>
    store.acquire('document:text:RP/test.txt', () => {
      const document = createDocumentResource({
        identity: 'document:text:RP/test.txt',
        sourcePath: 'RP/test.txt',
        initialSource: '0',
        parse: async source => source,
        save: async () => {
          writes.push(Number(document.snapshot().source))
        }
      })
      return document
    })
  const handle = acquire(),
    resource = handle.resource
  await resource.flush()
  return {
    ...resourceActions(handle, acquire, store),
    read: () => Number(resource.snapshot().source),
    content: () => resource.source.value,
    error: () => resource.error.value,
    setStatus: resource.setEditError,
    edit: value => resource.commitSource(String(value)),
    writes
  } satisfies ResourceOwnershipFixture
})

function textureState(value: number): TextureResourceState {
  return {
    imageData: {
      width: 1,
      height: 1,
      data: new Uint8ClampedArray([value, 0, 0, 255])
    } as ImageData
  }
}
resourceOwnershipContract('Texture resource/session conformance', async () => {
  const store = new EditorResourceRegistry(),
    writes: number[] = [],
    path = 'RP/textures/contract.tga'
  const initial = await encodeImageBytes(path, textureState(0).imageData)
  const acquire = () =>
    acquireTextureResource(path, store, {
      readBytes: async () => initial,
      saveBytes: async (_path, bytes) => {
        writes.push((await decodeImageBytes(path, bytes)).data[0]!)
      }
    })
  const handle = acquire(),
    resource = handle.resource
  await resource.ensureLoaded()
  await resource.flush()
  return {
    ...resourceActions(handle, acquire, store),
    read: () => resource.snapshot().value!.imageData.data[0]!,
    content: () => resource.value.value,
    error: () => resource.error.value,
    setStatus: resource.setError,
    edit: value => resource.commit(textureState(value)),
    writes
  } satisfies ResourceOwnershipFixture
})

function modelState(value: number): ModelResourceState {
  return {
    geometry: { formatVersion: '1.21.0', geometries: [], extras: {}, legacy: false },
    geometrySourceSnapshot: String(value),
    geometryPath: 'RP/models/contract.geo.json',
    animation: null,
    animationSourceSnapshot: null,
    animationPath: null,
    animationDirty: false,
    locks: {},
    selection: { geometry: 0, bone: null, cube: null, locator: null, face: 'north' }
  }
}
resourceOwnershipContract('Model collection/session conformance', async () => {
  const store = new EditorResourceRegistry(),
    writes: number[] = [],
    path = 'RP/models/contract.geo.json'
  const document = (sourcePath: string) =>
    store.acquire(`document:text:${sourcePath}`, () => {
      const source = createDocumentResource({
        identity: `document:text:${sourcePath}`,
        sourcePath,
        initialSource: '0',
        parse: async source => source,
        save: async () => {
          writes.push(Number(source.snapshot().source))
        }
      })
      return source
    }) as EditorResourceHandle<DocumentResource<unknown>>
  const acquire = () => acquireModelResource(path, null, store, document)
  const handle = acquire(),
    resource = handle.resource
  resource.bindSources({
    geometryPath: path,
    animationPath: null,
    parseGeometry: async () => modelState(0).geometry,
    parseAnimation: async () => null
  })
  await resource.load(modelState(0), { publish: false })
  await resource.flush()
  await whenSettled()
  return {
    ...resourceActions(handle, acquire, store),
    read: () => Number(resource.snapshot().value!.geometrySourceSnapshot),
    content: () => resource.value.value,
    error: () => resource.error.value,
    setStatus: message => resource.snapshotSources().geometry!.setEditError(message),
    edit: value => resource.commit(modelState(value)),
    writes
  } satisfies ResourceOwnershipFixture
})
