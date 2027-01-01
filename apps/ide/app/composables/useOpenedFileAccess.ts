import { createMemo } from '@solidjs/signals'
import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import { parseJsonc } from '@salplabs/ide-runtime/browser'
import { nullIfMissing } from '~/utils/notFound'
import type { OpenedFileStore } from '~/utils/openedFiles'
import { saveDocument, type SavedBinary, type SavedDocument } from '~/utils/documentWriter'
import { sameBytes } from '~/workbench/resources/binaryResource'
import type { IdeDocuments } from './useIdeDocuments'
import { useOpenedFileConflicts } from './useOpenedFileConflicts'

export type OpenedFileAccess = ReturnType<typeof useOpenedFileAccess>

/** Reads and saves files that were opened without a project, through their original file handles. */
export function useOpenedFileAccess(files: OpenedFileStore, documents: IdeDocuments) {
  const readers = createMemo(() => {
    void documents.activationRevision()
    const controller = documents.controller
    const operation = controller.captureOperation(() => documents.controller === controller)
    const sources = controller.sources
    const write = (path: string, bytes: Uint8Array) =>
      operation.runWrite(() => files.writeBytes(path, bytes))
    function markSaved(path: string, saved: Uint8Array) {
      const current = operation.isCurrent() && sources.getBytes(path)
      if (current && sameBytes(current, saved)) sources.setDocument(path, saved, false)
    }
    const encode = (text: string) => new TextEncoder().encode(text)
    const saveText = (document: SavedDocument, text: string) =>
      saveDocument(document, text, {
        controller,
        read: path => operation.run(() => nullIfMissing(() => files.readText(path))),
        write: (path, text) => write(path, encode(text)),
        publish: async (path, text) => markSaved(path, encode(text))
      })
    async function saveBytes(file: SavedBinary, bytes: Uint8Array) {
      const saved = bytes.slice()
      const { path } = file
      await controller.write(path, async () => {
        operation.assertCurrent()
        await file.checkDisk?.()
        await write(path, saved)
        markSaved(path, saved)
      })
    }
    function publishBinaryOverlay(path: string, bytes: Uint8Array, dirty: boolean) {
      operation.assertCurrent()
      if (!files.has(path)) throw new Error(`File is not open: ${path}`)
      sources.setDocument(path, bytes, dirty)
    }
    return {
      sources,
      readText: (path: string) => operation.run(() => controller.readText(path, files.readText)),
      readBytes: (path: string) => operation.run(() => sources.readBytes(path, files.readBytes)),
      readExternalText: (path: string) => operation.run(() => files.readText(path)),
      readExternalBytes: (path: string) => operation.run(() => files.readBytes(path)),
      parseJsonc,
      listFiles: () => operation.run(() => files.listResourceFiles()),
      saveText,
      saveBytes,
      subscribeBytes: (path: string, listener: (bytes: Uint8Array) => void) =>
        sources.subscribe(path, () => {
          const bytes = sources.getBytes(path)
          if (operation.isCurrent() && bytes) listener(bytes)
        }),
      publishBinaryOverlay,
      publishOverlay: (path: string, source: DraftSource, dirty: boolean) =>
        publishBinaryOverlay(path, new TextEncoder().encode(source.toString()), dirty)
    }
  })
  return {
    readers,
    conflicts: useOpenedFileConflicts(files, documents),
    saveText: (document: SavedDocument, text: string) => readers().saveText(document, text),
    saveBytes: (file: SavedBinary, bytes: Uint8Array) => readers().saveBytes(file, bytes),
    publishBinaryOverlay: (path: string, bytes: Uint8Array, dirty: boolean) =>
      readers().publishBinaryOverlay(path, bytes, dirty),
    publishOverlay: (path: string, source: DraftSource, dirty: boolean) =>
      readers().publishOverlay(path, source, dirty)
  }
}
