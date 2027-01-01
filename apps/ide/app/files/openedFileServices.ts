import type { ProjectController } from '~/workbench/editor/useIdeWorkspace'
import { withoutProject, type FileServices } from '~/workbench/resources/editorServices'
import { saveDocument } from './documentWriter'
import { nullIfMissing } from './notFound'
import type { OpenedFileStore } from './openedFiles'

const encode = (text: string) => new TextEncoder().encode(text)

/** Reads files that were opened without a project, and saves them where the user opened them. */
export function createOpenedFileServices(
  files: OpenedFileStore,
  controller: ProjectController
): FileServices {
  const { sources } = controller
  const operation = controller.captureOperation()
  const write = (path: string, bytes: Uint8Array) =>
    operation.runWrite(() => files.writeBytes(path, bytes))
  function markSaved(path: string, saved: Uint8Array) {
    if (operation.isCurrent()) sources.markSaved(path, saved)
  }
  const publishBinaryOverlay: FileServices['publishBinaryOverlay'] = (
    path,
    bytes,
    dirty,
    ownership
  ) => {
    if (!files.has(path)) throw new Error(`File is not open: ${path}`)
    sources.setRevision(path, ownership ? bytes : bytes.slice(), dirty)
  }
  return {
    ...withoutProject,
    readText: path => controller.readText(path, files.readText),
    readBytes: path => sources.readBytes(path, files.readBytes),
    readExternalText: files.readText,
    readExternalBytes: files.readBytes,
    // Nobody reports when such a file changes on disk.
    subscribeBytes: () => () => {},
    publishOverlay: (path, source, dirty) =>
      publishBinaryOverlay(path, encode(source.toString()), dirty, 'shared'),
    publishBinaryOverlay,
    saveText: (document, text) =>
      saveDocument(document, text, {
        controller,
        read: path => operation.run(() => nullIfMissing(() => files.readText(path))),
        write: (path, text) => write(path, encode(text)),
        publish: async (path, text) => markSaved(path, encode(text))
      }),
    async saveBytes(file, bytes) {
      const saved = bytes.slice()
      const { path } = file
      await controller.write(path, async () => {
        operation.assertCurrent()
        await file.checkDisk?.()
        await write(path, saved)
        markSaved(path, saved)
      })
    }
  }
}
