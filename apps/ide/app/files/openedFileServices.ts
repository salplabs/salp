import type { ProjectController } from '~/workbench/editor/useIdeWorkspace'
import { withoutProject, type FileServices } from '~/workbench/resources/editorServices'
import { saveDocument } from '~/utils/documentWriter'
import { nullIfMissing } from '~/utils/notFound'
import type { OpenedFileStore } from '~/utils/openedFiles'
import { sameBytes } from '~/utils/sameBytes'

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
    const current = operation.isCurrent() && sources.getBytes(path)
    if (current && sameBytes(current, saved)) sources.setDocument(path, saved, false)
  }
  function publishBinaryOverlay(path: string, bytes: Uint8Array, dirty: boolean) {
    if (!files.has(path)) throw new Error(`File is not open: ${path}`)
    sources.setDocument(path, bytes, dirty)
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
      publishBinaryOverlay(path, encode(source.toString()), dirty),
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
