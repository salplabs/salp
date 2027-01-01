import { afterEach, expect, it, vi } from 'vitest'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import type { FileOpenerHost } from '~/shared/fileOpeners'
import { imageBytesToPreviewUrl } from '~/shared/image/imageCodec'
import { textureFileOpeners } from './textureFileOpener'

vi.mock('~/shared/image/imageCodec', () => ({ imageBytesToPreviewUrl: vi.fn() }))
afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

it.each(['project switch', 'activation reset'])(
  'drops a texture decoded after %s and releases its URL',
  async change => {
    let finish!: (url: string) => void
    vi.mocked(imageBytesToPreviewUrl).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    const original = { fs: { readBytes: vi.fn(async () => new Uint8Array([1])) } }
    let opened = original
    const documents = createIdeDocuments()
    const openMedia = vi.spyOn(documents, 'openEditorTab')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const host = {
      project: () => opened,
      documents,
      showEditor: vi.fn(),
      placeEditor: vi.fn(),
      textureContext: () => null,
      fail: vi.fn()
    }
    const pending = textureFileOpeners[0]!.open!(
      { path: 'old.tga', textureSetPath: null } as never,
      host as never
    )
    await vi.waitFor(() => expect(imageBytesToPreviewUrl).toHaveBeenCalled())
    if (change === 'project switch') opened = { ...original }
    else await documents.dispose()
    finish('blob:old-activation')
    await pending
    expect(openMedia).not.toHaveBeenCalled()
    expect(revoke).toHaveBeenCalledWith('blob:old-activation')
    expect(host.fail).not.toHaveBeenCalled()
  }
)

it('does not place a tab after texture-set discovery outlives its activation', async () => {
  const documents = createIdeDocuments()
  let finish!: (exists: boolean) => void
  const readBytes = vi.fn()
  const opened = {
    fs: {
      exists: () =>
        new Promise<boolean>(resolve => {
          finish = resolve
        }),
      readBytes
    }
  }
  const placeEditor = vi.fn()
  const host = {
    documents,
    project: () => opened,
    showEditor: () => {},
    placeEditor,
    textureContext: () => null,
    fail: vi.fn()
  } as unknown as FileOpenerHost
  const opening = textureFileOpeners[0]!.open!({ path: 'RP/a.png', intent: 'explicit' }, host)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  await documents.dispose()
  finish(false)
  await opening
  expect(placeEditor).not.toHaveBeenCalled()
  expect(readBytes).not.toHaveBeenCalled()
})

it.each(['before read', 'during read'])('opens effective unsaved bytes %s', async timing => {
  const documents = createIdeDocuments()
  const path = 'RP/stone.png'
  const unsaved = new Uint8Array([7, 8, 9])
  let finish!: (bytes: Uint8Array) => void
  const readBytes = vi.fn(
    () =>
      new Promise<Uint8Array>(resolve => {
        finish = resolve
      })
  )
  const opened = { fs: { readBytes } }
  vi.mocked(imageBytesToPreviewUrl).mockResolvedValueOnce('blob:effective')
  const host = {
    documents,
    project: () => opened,
    showEditor: vi.fn(),
    placeEditor: vi.fn(),
    textureContext: () => null,
    fail: vi.fn()
  } as unknown as FileOpenerHost
  if (timing === 'before read') documents.controller.sources.set(path, unsaved)
  const opening = textureFileOpeners[0]!.open!(
    { path, intent: 'default', textureSetPath: null },
    host
  )
  if (timing === 'during read') {
    await vi.waitFor(() => expect(readBytes).toHaveBeenCalledOnce())
    documents.controller.sources.set(path, unsaved)
    finish(new Uint8Array([1]))
  }
  await opening
  expect(imageBytesToPreviewUrl).toHaveBeenCalledWith(path, unsaved)
  expect(documents.controller.sources.getBytes(path)).toEqual(unsaved)
  expect(documents.tabs()[0]?.kind).toBe('image')
  if (timing === 'before read') expect(readBytes).not.toHaveBeenCalled()
  await documents.dispose()
})

it('forgets the bytes of an image when its last tab closes', async () => {
  const documents = createIdeDocuments()
  const path = 'RP/stone.png'
  const opened = { fs: { readBytes: async () => new Uint8Array([1]) } }
  vi.mocked(imageBytesToPreviewUrl).mockResolvedValueOnce('blob:image')
  const host = {
    documents,
    project: () => opened,
    showEditor: vi.fn(),
    placeEditor: vi.fn(),
    textureContext: () => null,
    fail: vi.fn()
  } as unknown as FileOpenerHost
  await textureFileOpeners[0]!.open!({ path, intent: 'default', textureSetPath: null }, host)
  expect(documents.controller.sources.getBytes(path)).toEqual(new Uint8Array([1]))
  const [tab] = documents.tabs()
  documents.closeTab(tab!.id)
  await documents.tabHost.close(tab!.id)
  expect(documents.controller.sources.getBytes(path)).toBeNull()
  await documents.dispose()
})
