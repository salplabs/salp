import { setKeybindOverride } from '~/shell/actions/keybinds'
import { editorServices } from '../../../../test/editorServices'
import { savesBytes, savesText } from '../../../../test/savedFiles'
import { Blob as NodeBlob } from 'node:buffer'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen, within } from '@testing-library/dom'
import { ViewShown } from '@salplabs/ui'
import { createEffect, createRoot, createSignal, flush } from 'solid-js'
import { whenSettled as settledTick } from '~/shared/settled'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ColorPanel } from './studio/StudioColorPanel'
import { LayersPanel } from './studio/StudioPanels'
import { opens } from '~/workbench/studio/ui/opens.fixture'
import { TextureEditor } from './TextureEditor'
import { testTextureSource } from './testTextureSource'
import { acquireTextureResource } from '../textureEditorResource'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { encodeImageBytes } from '~/shared/image/imageCodec'
import {
  SPRITE_HISTORY_LIMIT,
  SpriteViews,
  applySpriteEdit,
  createSprite
} from '@salplabs/editor-texture/sprite'
import { layerFilePathFor } from '~/workbench/editor/studioFiles'

const cleanup: Array<() => void> = []
beforeEach(() => {
  // A 2D context whose every method is a no-op; the studio's renderer only draws.
  const context = new Proxy(
    {},
    {
      get: (_target, key) =>
        key === 'getImageData'
          ? () => ({ width: 1, height: 1, data: new Uint8ClampedArray(4) })
          : key === 'canvas'
            ? undefined
            : () => {},
      set: () => true
    }
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => context as CanvasRenderingContext2D
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback =>
    callback(new Blob())
  )
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL() {
        return 'blob:preview'
      }

      static revokeObjectURL() {}
    }
  )
  vi.stubGlobal(
    'ImageData',
    class {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number
      ) {}
    }
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
})
afterEach(() => {
  vi.useRealTimers()
  cleanup
    .splice(0)
    .reverse()
    .forEach(stop => stop())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('explains why Merge down is unavailable over a zero-opacity layer', () => {
  const sprite = applySpriteEdit(createSprite(1, 1), { kind: 'addLayer' })!
  const layers = [sprite.layers[1]!, { ...sprite.layers[0]!, opacity: 0 }]
  const edit = vi.fn()
  const studio = {
    views: new SpriteViews(),
    layers: () => layers,
    layerId: () => layers[0]!.id,
    activeLayer: () => layers[0],
    sprite: () => null,
    frameId: () => 'f1',
    commands: { edit }
  }
  const view = render(() => <LayersPanel studio={studio as never} />)
  const merge = screen.getByRole('button', { name: /Merge down/ })
  expect.soft(merge.getAttribute('aria-disabled')).toBe('true')
  expect.soft(merge.getAttribute('aria-label')).toMatch(/opacity/i)
  fireEvent.click(merge)
  expect(edit).not.toHaveBeenCalled()
  view.unmount()
})

it('preserves the alpha byte when editing only a swatch hue', () => {
  const updateSwatch = vi.fn()
  const studio = {
    palette: () => [0xfe332211],
    primary: () => 0xff000000,
    secondary: () => 0xffffffff,
    recentColors: () => [],
    settings: () => ({}),
    tgaView: { fit: (color: number) => color, opacityRange: () => ({ min: 0, max: 100 }) },
    palettes: { available: () => false, busy: () => false, error: () => null },
    commands: { updateSwatch }
  }
  const view = render(() => <ColorPanel studio={studio as never} />)
  fireEvent.dblClick(screen.getByLabelText(/Swatch #112233fe/i))
  flush()
  const picker = within(screen.getByRole('group', { name: 'Edit swatch' }))
  fireEvent.keyDown(picker.getByLabelText('Color hue'), { key: 'ArrowRight' })
  expect(updateSwatch).toHaveBeenCalledOnce()
  const color = updateSwatch.mock.calls[0]![1]
  expect(color).not.toBe(0xfe332211)
  expect(color >>> 24).toBe(254)
  view.unmount()
})

async function openTexture(services = {}, height = 1, isShown = () => true) {
  const store = new EditorResourceRegistry()
  cleanup.push(() => store.clear())
  const path = 'RP/textures/blocks/test.tga'
  const row = [10, 20, 30, 255, 200, 100, 50, 128]
  const data = new Uint8ClampedArray(Array.from({ length: height }, () => row).flat())
  const bytes = await encodeImageBytes(path, { width: 2, height, data } as ImageData)
  store.bindServices(editorServices({ readBytes: async () => bytes }))
  const resource = acquireTextureResource(path, store)
  const source = testTextureSource(
    { path, context: { readBytes: async () => bytes, ...services } as never },
    resource.resource
  )
  cleanup.push(() => {
    source.dispose()
    resource.release()
  })
  const view = render(() => (
    <ViewShown value={isShown}>
      <TextureEditor model={source.model} />
    </ViewShown>
  ))
  await vi.waitFor(() => {
    flush()
    expect(screen.getByLabelText('Texture Studio')).toBeTruthy()
    expect(source.handle()?.capabilities?.texture).toBeTruthy()
    expect(resource.resource.value.value).toBeTruthy()
  })
  await settledTick()
  flush()
  return { view, source, resource }
}

it('keeps the mounted studio when the edit context becomes read-only', async () => {
  const { view, source } = await openTexture()
  const root = screen.getByLabelText('Texture Studio')
  const handle = source.handle()
  const context = source.model.props().context
  expect(context).toBeTruthy()
  source.setReadonly(true)
  flush()
  expect(source.model.props().context).toBeNull()
  const pane = source.pane()
  if (pane?.type !== 'feature') throw new Error('Expected the texture editor')
  expect(pane.model).toBe(source.model)
  expect(source.handle()).toBe(handle)
  expect(screen.getByLabelText('Texture Studio')).toBe(root)
  source.setReadonly(false)
  flush()
  expect(source.model.props().context).toBe(context)
  expect(source.handle()).toBe(handle)
  view.unmount()
})

it('leaves rebound tool shortcuts to the workbench', async () => {
  const { view, source } = await openTexture()
  const root = screen.getByLabelText('Texture Studio')
  const texture = source.handle()!.capabilities!.texture!
  texture.setTool!('eraser')
  flush()
  setKeybindOverride('texture.tool.pencil', [{ key: 'p' }])
  try {
    expect(fireEvent.keyDown(root, { key: 'b' })).toBe(true)
    flush()
    expect(screen.getByLabelText('Eraser').getAttribute('aria-pressed')).toBe('true')
    expect(fireEvent.keyDown(root, { key: 'G', shiftKey: true })).toBe(true)
  } finally {
    setKeybindOverride('texture.tool.pencil', null)
    view.unmount()
  }
})

it('leaves Space and Enter to the focused studio button', async () => {
  const { view } = await openTexture()
  const button = screen.getByRole('button', { name: 'New layer' })
  const root = screen.getByLabelText('Texture Studio')
  button.focus()
  for (const key of [' ', 'Enter']) {
    expect.soft(fireEvent.keyDown(button, { key })).toBe(true)
    fireEvent.keyUp(button, { key })
    expect.soft(fireEvent.keyDown(root, { key })).toBe(false)
    fireEvent.keyUp(root, { key })
  }
  view.unmount()
})

it('opens TGA textures in Texture Studio and edits them through IDE image actions', async () => {
  const { view, source, resource } = await openTexture()
  source.handle()!.capabilities!.texture!.flip!('horizontal')
  await source.handle()!.flush!()
  expect([...resource.resource.value.value!.imageData.data]).toEqual([
    200, 100, 50, 128, 10, 20, 30, 255
  ])
  await source.handle()!.undo!()
  await vi.waitFor(() => expect(resource.resource.value.value!.imageData.data[0]).toBe(10))
  view.unmount()
})

it('replays a folded undo step on the layered document back to the save point', async () => {
  const store = new EditorResourceRegistry()
  cleanup.push(() => store.clear())
  const path = 'RP/textures/blocks/fold.tga'
  const image = {
    width: 2,
    height: 1,
    data: new Uint8ClampedArray([10, 20, 30, 255, 200, 100, 50, 255])
  } as ImageData
  const bytes = await encodeImageBytes(path, image)
  store.bindServices(
    editorServices({
      readBytes: async () => bytes,
      readExternalBytes: async () => bytes,
      saveBytes: savesBytes(async () => true)
    })
  )
  const resource = acquireTextureResource(path, store)
  const source = testTextureSource(
    { path, context: { readBytes: async () => bytes } as never },
    resource.resource
  )
  cleanup.push(() => {
    source.dispose()
    resource.release()
  })
  const view = render(() => <TextureEditor model={source.model} />)
  await vi.waitFor(() => {
    flush()
    expect(source.handle()?.capabilities?.texture).toBeTruthy()
    expect(resource.resource.value.value).toBeTruthy()
  })
  await settledTick()
  flush()
  const layers = () => screen.getByRole('listbox', { name: 'Layers' }).children.length
  const texture = source.handle()!.capabilities!.texture!
  const step = async (run: () => unknown) => {
    await run()
    await source.handle()!.flush!()
    await settledTick()
    flush()
  }
  await step(() => fireEvent.click(screen.getByRole('button', { name: 'New layer' })))
  expect(layers()).toBe(2)
  await step(() => resource.resource.save())
  const saved = [...resource.resource.value.value!.imageData.data]
  // Past the IDE limit the steps after the save fold into one.
  for (let index = 0; index < SPRITE_HISTORY_LIMIT + 5; index++)
    await step(() => texture.rotate!(2))
  expect(resource.resource.history.undoSize).toBe(SPRITE_HISTORY_LIMIT)
  while (resource.resource.history.canUndo) await step(() => source.handle()!.undo!())
  expect([...resource.resource.value.value!.imageData.data]).toEqual(saved)
  expect(resource.resource.dirty.value).toBe(false)
  // The studio stepped its document instead of flattening it from pixels.
  expect(layers()).toBe(2)
  view.unmount()
}, 60_000)

it('shows a texture that cannot be edited at a readable size, without paint capabilities', async () => {
  const path = 'RP/textures/items/readonly.tga'
  const image = { width: 16, height: 32, data: new Uint8ClampedArray(16 * 32 * 4).fill(255) }
  const bytes = await encodeImageBytes(path, image as ImageData)
  const view = showReadOnly(path, async () => bytes)
  const canvas = (await screen.findByRole('img', { name: path })) as HTMLCanvasElement
  expect([canvas.width, canvas.height]).toEqual([16, 32])
  expect(canvas.style.width).toBe('192px')
  expect(screen.getByText(/16×32/)).toBeTruthy()
  expect(view.source.handle()?.capabilities).toBeUndefined()
  expect(screen.queryByLabelText('Texture Studio')).toBeNull()
})

it('says why a texture that cannot be edited does not show', async () => {
  showReadOnly('RP/textures/items/broken.tga', async () => new Uint8Array([1, 2]))
  expect((await screen.findByRole('alert')).textContent).toContain('Could not show this texture.')
  expect(screen.queryByRole('img', { name: /broken/ })).toBeNull()
})

function showReadOnly(path: string, readBytes: () => Promise<Uint8Array>) {
  const store = new EditorResourceRegistry(editorServices({ readBytes }))
  const resource = acquireTextureResource(path, store)
  const source = testTextureSource({ path, context: null }, resource.resource)
  const view = render(() => <TextureEditor model={source.model} />)
  cleanup.push(() => {
    view.unmount()
    source.dispose()
    resource.release()
    store.clear()
  })
  return { source }
}

it('tries a texture again that could not be read', async () => {
  vi.stubGlobal('Blob', NodeBlob)
  const path = 'RP/textures/blocks/asleep.tga'
  const image = { width: 1, height: 1, data: new Uint8ClampedArray([10, 20, 30, 255]) } as ImageData
  const bytes = await encodeImageBytes(path, image)
  let isAsleep = true
  const readBytes = async () => {
    if (isAsleep) throw new Error('The disk is asleep')
    return bytes
  }
  const store = new EditorResourceRegistry(editorServices({ readBytes }))
  const resource = acquireTextureResource(path, store)
  const source = testTextureSource({ path, context: { readBytes } as never }, resource.resource)
  const view = render(() => <TextureEditor model={source.model} />)
  cleanup.push(() => {
    view.unmount()
    source.dispose()
    resource.release()
    store.clear()
  })
  const retry = await screen.findByRole('button', { name: 'Try again' })
  expect(screen.getByRole('alert').textContent).toContain('The disk is asleep')
  isAsleep = false
  fireEvent.click(retry)
  await vi.waitFor(() => {
    flush()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(resource.resource.value.value?.imageData.width).toBe(1)
  })
})

it('keeps rejected layers protected until moving the old file to Trash succeeds', async () => {
  // The DOM test Blob has no stream for the layer file compressor.
  vi.stubGlobal('Blob', NodeBlob)
  const store = new EditorResourceRegistry()
  cleanup.push(() => store.clear())
  const path = 'RP/textures/blocks/test.tga'
  const image = { width: 1, height: 1, data: new Uint8ClampedArray([10, 20, 30, 255]) } as ImageData
  const bytes = await encodeImageBytes(path, image)
  const layers = layerFilePathFor(path)
  const disk = new Map([[layers, '{']])
  const readText = async (target: string) => disk.get(target) ?? ''
  const deleteFile = vi
    .fn(async (target: string) => {
      disk.delete(target)
    })
    .mockRejectedValueOnce(new Error('Cannot move file'))
  const saveText = vi.fn(async (target: string, text: string) => {
    disk.set(target, text)
    return true
  })
  const context = { readBytes: async () => bytes, readText }
  store.bindServices(
    editorServices({
      ...context,
      readExternalText: async target => {
        const text = disk.get(target)
        if (text === undefined) throw new DOMException(target, 'NotFoundError')
        return text
      },
      readExternalBytes: async () => bytes,
      saveBytes: savesBytes(async () => true),
      saveText: savesText(saveText),
      deleteFile
    })
  )
  const resource = acquireTextureResource(path, store)
  const source = testTextureSource({ path, context }, resource.resource)
  cleanup.push(() => {
    source.dispose()
    resource.release()
  })
  const view = render(() => <TextureEditor model={source.model} />)
  const move = () => screen.getByRole('button', { name: 'Move layer file to Trash' })
  const add = () => {
    fireEvent.click(screen.getByRole('button', { name: 'New layer' }))
    flush()
  }
  await vi.waitFor(() => {
    flush()
    expect(screen.getByText('The saved layer file is invalid.')).toBeTruthy()
  })
  fireEvent.click(move())
  await vi.waitFor(() => {
    flush()
    expect(screen.getByText(/Could not move the layer file/)).toBeTruthy()
  })
  add()
  expect(screen.getByRole('listbox', { name: 'Layers' }).children.length).toBe(1)
  expect(disk.get(layers)).toBe('{')
  expect(saveText).not.toHaveBeenCalled()
  fireEvent.click(move())
  await vi.waitFor(() => {
    flush()
    expect(screen.queryByRole('button', { name: 'Move layer file to Trash' })).toBeNull()
  })
  // Edits of the layer file in another tab are not discarded.
  expect(deleteFile).toHaveBeenLastCalledWith(layers)
  expect(disk.has(layers)).toBe(false)
  add()
  expect(screen.getByRole('listbox', { name: 'Layers' }).children.length).toBe(2)
  expect(await resource.resource.save()).toBe(true)
  expect(JSON.parse(disk.get(layers)!).layers).toHaveLength(2)
  view.unmount()
})

it('commits a cancelled touch stroke once and undoes it after a second finger intervenes', async () => {
  const { source, view, resource } = await openTexture()
  const canvas = screen.getByLabelText('Editable texture canvas') as HTMLCanvasElement
  canvas.hasPointerCapture = id => id === 7
  canvas.setPointerCapture = vi.fn()
  const touch = {
    pointerType: 'touch',
    pointerId: 7,
    button: 0,
    buttons: 1,
    clientX: 0,
    clientY: 0
  }
  fireEvent.pointerDown(canvas, touch)
  fireEvent.pointerDown(canvas, { ...touch, pointerId: 8, clientX: 1 })
  fireEvent.pointerCancel(canvas, touch)
  await source.handle()!.flush!()
  await settledTick()
  flush()
  expect(resource.resource.history.undoSize).toBe(1)
  expect([...resource.resource.snapshot().value!.imageData.data]).toEqual([
    0, 0, 0, 255, 200, 100, 50, 128
  ])
  await source.handle()!.undo!()
  await vi.waitFor(() => expect(resource.resource.snapshot().value!.imageData.data[0]).toBe(10))
  view.unmount()
})

const failing = () => Promise.reject(new Error('gone'))
it.each([
  ['a file that cannot be read', failing, {}],
  ['a file that is no image', async () => new Uint8Array([1, 2, 3]), {}],
  ['a project that is still indexed', undefined, { indexReady: () => false }],
  [
    'an index that cannot answer',
    undefined,
    {
      requestModelAssets: failing,
      requestLightningFind: failing,
      readText: failing,
      parseJsonc: failing
    }
  ]
])('opens with %s', async (_what, read, context) => {
  const store = new EditorResourceRegistry()
  cleanup.push(() => store.clear())
  const path = 'RP/textures/blocks/test.tga'
  const image = { width: 1, height: 1, data: new Uint8ClampedArray(4) } as ImageData
  const bytes = await encodeImageBytes(path, image)
  const readBytes = read ?? (async () => bytes)
  store.bindServices(editorServices({ readBytes }))
  const resource = acquireTextureResource(path, store)
  const source = testTextureSource(
    { path, context: { readBytes, ...context } as never },
    resource.resource
  )
  cleanup.push(() => {
    source.dispose()
    resource.release()
  })
  const view = render(() => <TextureEditor model={source.model} />)
  cleanup.push(view.unmount)
  await opens(() => (screen.queryByLabelText('New layer') ? null : 'closed'))
})

it('looks for the models of a texture once, however often it is edited', async () => {
  const requestModelAssets = vi.fn(async () => ({ seedIdentifiers: [], owners: [] }))
  const { view, source } = await openTexture({
    requestModelAssets,
    requestLightningFind: async () => [],
    readText: async () => '{}',
    parseJsonc: async () => ({})
  })
  const publications = vi.fn()
  createRoot(dispose => {
    cleanup.push(dispose)
    createEffect(() => source.model.commands.resource()?.revision.value, publications, {
      defer: true
    })
  })
  flush()
  source.handle()!.capabilities!.texture!.flip!('horizontal')
  await source.handle()!.flush!()
  await settledTick()
  flush()
  expect(publications).toHaveBeenCalled()
  expect(requestModelAssets).toHaveBeenCalledOnce()
  view.unmount()
})

it('asks for the biome tints again when the project index has changed', async () => {
  const [revision, setRevision] = createSignal(0)
  const requestBiomeTints = vi.fn(async () => ({ atlasKeys: [], usages: [] }))
  const { view } = await openTexture({ revision, requestBiomeTints })
  expect(requestBiomeTints).toHaveBeenCalledOnce()
  setRevision(1)
  flush()
  await settledTick()
  expect(requestBiomeTints).toHaveBeenCalledTimes(2)
  view.unmount()
})

it('stands still while hidden, and plays on when it shows again', async () => {
  const [isShown, show] = createSignal(true)
  const { view, source } = await openTexture({}, 2, isShown)
  const press = async (name: string) => {
    fireEvent.click(screen.getByRole('button', { name }))
    await source.handle()!.flush!()
    await settledTick()
    flush()
  }
  await press('New empty frame')
  const position = () => screen.getByText(/^\d\/2/).textContent!.slice(0, 1)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  source.handle()!.selectAll!()
  fireEvent.click(screen.getByRole('button', { name: 'Play flipbook' }))
  flush()
  const wait = (time: number) => {
    vi.advanceTimersByTime(time)
    flush()
    return position()
  }
  const start = position()
  const next = wait(500)
  expect(next).not.toBe(start)
  wait(400)
  show(false)
  flush()
  expect(wait(500)).toBe(next)
  // Neither the frames nor the edge of the selection wake up.
  expect(vi.getTimerCount()).toBe(0)
  show(true)
  flush()
  expect(screen.getByRole('button', { name: 'Pause flipbook' })).toBeTruthy()
  expect(wait(490)).toBe(next)
  expect(wait(10)).toBe(start)
  view.unmount()
})
