import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import type { DocumentResource } from '~/workbench/resources/editorResourceTypes'
import type { EditorServices } from './editorDefinitions'
import { acquireLinkedFiles } from './linkedFiles'

/** Linked files over an in-memory project; `disk` only changes on a save. */
export function linkedFilesFixture(
  files: Record<string, string | Uint8Array>,
  services: EditorServices = {}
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
  const resources = new EditorResourceRegistry()
  const open = (tabId: string) =>
    acquireLinkedFiles({
      tab: { id: tabId } as never,
      resources,
      services: {
        readExternalText: readText,
        readExternalBytes: readBytes,
        readBytes,
        readText: path => live(path),
        // As the project does: an open buffer counts as an existing file.
        createText: async (path, source) => {
          if (disk.has(path) || resources.forPath(path).some(entry => entry.kind === 'document'))
            throw new Error(`${path} already exists.`)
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
        saveText: async (path, source) => {
          const document = resources
            .forPath(path)
            .find((entry): entry is DocumentResource<unknown> => entry.kind === 'document')
          if (!disk.has(path) && document && document.observedDisk() !== null) throw missing(path)
          disk.set(path, source)
          if (document?.snapshot().source === source) document.markClean()
        },
        saveBytes: async (path, bytes) => {
          disk.set(path, bytes)
        },
        ...services
      }
    })
  const handle = open('tab')
  /** A file as the editors see it: its unsaved text first. */
  const live = async (path: string) => {
    const document = resources.forPath(path).find(resource => resource.kind === 'document') as
      | { snapshot(): { source: string } }
      | undefined
    return document?.snapshot().source ?? readText(path)
  }
  return { disk, resources, files: handle.resource, release: handle.release, open, live }
}
