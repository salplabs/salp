import {
  saveDocument,
  type SavedBinary,
  type SavedDocument,
  type SaveResult
} from '~/files/documentWriter'

/** A `saveText` service that writes every text, and has nobody else to tell. */
export const savesText =
  (write: (path: string, text: string) => unknown) =>
  async (document: SavedDocument, text: string): Promise<SaveResult> => {
    await write(document.path, text)
    return { kind: 'written', published: Promise.resolve() }
  }

export const savesBytes =
  (write: (path: string, bytes: Uint8Array) => unknown) =>
  async (file: SavedBinary, bytes: Uint8Array): Promise<void> => {
    await file.checkDisk?.()
    await write(file.path, bytes)
  }

/** The `save` option of a document without a project. */
export const savesWith =
  (write: (text: string) => unknown) =>
  async (text: string): Promise<SaveResult> => {
    await write(text)
    return { kind: 'written', published: Promise.resolve() }
  }

/** A `saveText` service over files in memory, which finds conflicts as the app does. */
export const savesInto =
  (files: Map<string, string>) =>
  (document: SavedDocument, text: string): Promise<SaveResult> =>
    saveDocument(document, text, {
      controller: { write: (_path, operation) => operation() },
      read: async path => files.get(path) ?? null,
      write: async (path, text) => void files.set(path, text),
      publish: async () => {}
    })

/** A file that doesn't exist yet, for a service that is called directly. */
export const unsaved = (path: string, source = ''): SavedDocument => ({
  path,
  isExpected: disk => disk === null,
  snapshot: () => ({ source })
})
