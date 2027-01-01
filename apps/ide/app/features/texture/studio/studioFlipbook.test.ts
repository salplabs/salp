import { editorServices } from '../../../../test/editorServices'
import { savesText } from '../../../../test/savedFiles'
import { createRoot, flush as flushSignals } from '@solidjs/signals'
import { afterEach, expect, it, vi } from 'vitest'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { encodeImageBytes } from '~/shared/image/imageCodec'
import { acquireTextureResource } from '../textureEditorResource'
import { createStudioDocument } from './studioDocument'

const TEXTURE = 'RP/textures/blocks/stone.tga'
const FLIPBOOKS = 'RP/textures/flipbook_textures.json'
const LAVA = { flipbook_texture: 'textures/blocks/lava', atlas_tile: 'lava', ticks_per_frame: 2 }
const STONE = { flipbook_texture: 'textures/blocks/stone', atlas_tile: 'stone', ticks_per_frame: 5 }

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** A studio on a texture whose pack has a `flipbook_textures.json` with these entries. */
async function openStudio(...entries: object[]) {
  const image = { width: 4, height: 4, data: new Uint8ClampedArray(64).fill(255) } as ImageData
  const bytes = await encodeImageBytes(TEXTURE, image)
  const readText = async (path: string) => {
    if (path !== FLIPBOOKS) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return JSON.stringify(entries, null, 2)
  }
  const parseJsonc = async (source: string) => JSON.parse(source)
  const services = {
    readBytes: async () => bytes,
    readText,
    readExternalText: readText,
    saveText: savesText(async () => true),
    parseJsonc
  }
  const store = new EditorResourceRegistry(editorServices(services))
  store.bindServices(editorServices(services))
  const { resource, release } = acquireTextureResource(TEXTURE, store)
  const flipbooks = resource.setFlipbookDocument(FLIPBOOKS)!
  await flipbooks.flush()
  const studio = createRoot(dispose => {
    cleanups.push(release, dispose)
    return createStudioDocument({
      path: () => TEXTURE,
      context: () =>
        ({
          readBytes: async () => bytes,
          readText,
          parseJsonc,
          requestLightningFind: async () => [FLIPBOOKS]
        }) as never,
      resource: () => resource,
      replaced() {},
      changed() {},
      settle() {}
    })
  })
  cleanups.push(() => studio.dispose())
  await vi.waitFor(() => {
    flushSignals()
    expect(studio.loading()).toBe(false)
  })
  return { studio, flipbooks }
}

type Flipbooks = Awaited<ReturnType<typeof openStudio>>['flipbooks']

const entriesOf = (flipbooks: Flipbooks) => JSON.parse(flipbooks.snapshot().source)

/** Somebody types into the file while the next write of the studio waits for another edit. */
function typeBeforeNextWrite(flipbooks: Flipbooks) {
  const { document, edit } = flipbooks
  vi.spyOn(flipbooks, 'edit').mockImplementationOnce((...write) => {
    const other = Promise.withResolvers<null>()
    void edit(() => other.promise)
    const written = edit(...write)
    document.edit({ changes: [{ from: 1, to: 1, insert: document.text.create(' ') }] })
    other.resolve(null)
    return written
  })
}

it('leaves the first entry alone when its own could not be added', async () => {
  const { studio, flipbooks } = await openStudio(LAVA)
  typeBeforeNextWrite(flipbooks)
  studio.registerFlipbook()
  await studio.flush()
  flushSignals()
  studio.editFlipbook({ ticks_per_frame: 7 })
  await studio.flush()
  expect(entriesOf(flipbooks)).toEqual([LAVA])

  studio.registerFlipbook()
  await studio.flush()
  expect(entriesOf(flipbooks)).toEqual([LAVA, { ...STONE, ticks_per_frame: 10 }])
})

it('finds its entry again after somebody added one above it', async () => {
  const { studio, flipbooks } = await openStudio(STONE)
  await vi.waitFor(() => {
    flushSignals()
    expect(studio.flipbook()?.entryIndex).toBe(0)
  })
  const { document } = flipbooks
  const insert = document.text.create(`${JSON.stringify(LAVA)},`)
  document.edit({ changes: [{ from: 1, to: 1, insert }] })
  studio.editFlipbook({ ticks_per_frame: 7 })
  await studio.flush()
  expect(entriesOf(flipbooks)).toEqual([LAVA, { ...STONE, ticks_per_frame: 7 }])
})

it('leaves fields alone that somebody else changed in its entry', async () => {
  const { studio, flipbooks } = await openStudio({ ...STONE, blend_frames: false })
  await vi.waitFor(() => {
    flushSignals()
    expect(studio.flipbook()?.entryIndex).toBe(0)
  })
  const { document } = flipbooks
  const typed = JSON.stringify([{ ...STONE, atlas_tile: 'rock', frames: [1, 0] }])
  const changes = [{ from: 0, to: document.text.length, insert: document.text.create(typed) }]
  document.edit({ changes })
  studio.editFlipbook({ ticks_per_frame: 7 })
  await studio.flush()
  const entry = { ...STONE, atlas_tile: 'rock', ticks_per_frame: 7, frames: [1, 0] }
  expect(entriesOf(flipbooks)).toEqual([entry])

  studio.editFlipbook({ frames: undefined })
  await studio.flush()
  expect(entriesOf(flipbooks)).toEqual([{ ...STONE, atlas_tile: 'rock', ticks_per_frame: 7 }])
})

it('writes a refused edit together with the next one', async () => {
  const { studio, flipbooks } = await openStudio(STONE)
  await vi.waitFor(() => {
    flushSignals()
    expect(studio.flipbook()?.heuristic).toBe(false)
  })
  typeBeforeNextWrite(flipbooks)
  studio.editFlipbook({ ticks_per_frame: 7 })
  await studio.flush()
  expect(entriesOf(flipbooks)).toEqual([STONE])
  studio.editFlipbook({ blend_frames: false })
  await studio.flush()
  expect(entriesOf(flipbooks)).toEqual([{ ...STONE, ticks_per_frame: 7, blend_frames: false }])
})

it('keeps text unsaved that somebody typed while a write was being made', async () => {
  const { studio, flipbooks } = await openStudio(STONE)
  await vi.waitFor(() => {
    flushSignals()
    expect(studio.flipbook()?.heuristic).toBe(false)
  })
  const { document, edit } = flipbooks
  vi.spyOn(flipbooks, 'edit').mockImplementationOnce((...write) => {
    const written = edit(...write)
    document.edit({ changes: [{ from: 1, to: 1, insert: document.text.create(' ') }] })
    return written
  })
  studio.editFlipbook({ ticks_per_frame: 7 })
  await studio.flush()
  expect(flipbooks.snapshot().source).toMatch(/^\[ /)
  expect(flipbooks.snapshot().dirty).toBe(true)
})
