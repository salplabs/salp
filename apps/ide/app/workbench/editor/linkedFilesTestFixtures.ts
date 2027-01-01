import { editorServices } from '../../../test/editorServices'
import { savesBytes, savesInto } from '../../../test/savedFiles'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import type { EditorServices } from '~/workbench/resources/editorServices'
import { acquireLinkedFiles } from './linkedFiles'

/** Linked files over an in-memory project; `disk` only changes on a save. */
export function linkedFilesFixture(
  files: Record<string, string | Uint8Array>,
  services: Partial<EditorServices> = {}
) {
  const disk = new Map(Object.entries(files))
  const missing = (path: string) =>
    Object.assign(new Error(`${path} was not found.`), { code: 'not-found', name: 'NotFoundError' })
  const read = async (path: string) => {
    const content = disk.get(path)
    if (content === undefined) throw missing(path)
    return content
  }
  const readText = async (path: string) => (await read(path)) as string
  const readBytes = async (path: string) => (await read(path)) as Uint8Array
  const fileServices = editorServices({
    readExternalText: readText,
    readExternalBytes: readBytes,
    readBytes,
    readText: path => live(path),
    // As the project does: an open buffer counts as an existing file.
    createText: async (path, source) => {
      if (disk.has(path) || resources.documentAt(path)) throw new Error(`${path} already exists.`)
      disk.set(path, source)
    },
    createBytes: async (path, bytes) => {
      if (disk.has(path)) throw new Error(`${path} already exists.`)
      disk.set(path, bytes)
    },
    deleteFile: async path => {
      disk.delete(path)
    },
    // As the project does: a file that was on disk and is gone is not written again.
    saveText: (document, text) => savesInto(disk as Map<string, string>)(document, text),
    saveBytes: savesBytes((path, bytes) => disk.set(path, bytes)),
    ...services
  })
  const resources = new EditorResourceRegistry(fileServices)
  resources.bindServices(fileServices)
  const open = (tabId: string) => acquireLinkedFiles({ tab: { id: tabId } as never, resources })
  const handle = open('tab')
  /** A file as the editors see it: its unsaved text first. */
  const live = async (path: string) =>
    resources.documentAt(path)?.snapshot().source ?? readText(path)
  return { disk, resources, files: handle.resource, release: handle.release, open, live }
}
