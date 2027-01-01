import type { WorkspaceController } from '@salplabs/ide-core/workspace'

/** What the writer asks a document while it saves it. */
export type SavedDocument = {
  /** A running save keeps the file from being moved. */
  readonly path: string
  /** Whether the save may replace this text of the file. Null if the file doesn't exist. */
  isExpected(disk: string | null): boolean
  snapshot(): { readonly source: string }
}

/** A binary file, which keeps its conflicts to itself. */
export type SavedBinary = {
  readonly path: string
  /** Throws if the file on disk isn't what the edits are based on. */
  checkDisk?(): Promise<void>
  hasNewerEdits?(): boolean
}

/** How a save ended. One that failed rejects, before or after the text was written. */
export type SaveResult<C = string> =
  /** The file is on disk. `published` ends when the rest of the app knows about it. */
  | { kind: 'written'; published: Promise<void> }
  /** The file isn't what the document knows, and was left alone. Null if it is gone. */
  | { kind: 'conflict'; disk: C | null }

/** Where files are stored: in the open project, or where the user opened them without one. */
export type DocumentStorage = {
  controller: Pick<WorkspaceController, 'write'>
  /** Null if the file doesn't exist. */
  read(path: string): Promise<string | null>
  write(path: string, text: string): Promise<void>
  publish(path: string, text: string): Promise<void>
}

/** Writes the text of a document. The document changes its own state with the result. */
export function saveDocument(
  document: SavedDocument,
  text: string,
  storage: DocumentStorage
): Promise<SaveResult> {
  const { path } = document
  const { promise, resolve, reject } = Promise.withResolvers<SaveResult>()
  const turn = storage.controller.write(path, async () => {
    // Another program can still write between this read and the write.
    const disk = await storage.read(path)
    if (!document.isExpected(disk) && disk !== text) return resolve({ kind: 'conflict', disk })
    await storage.write(path, text)
    const published = storage.publish(path, text)
    resolve({ kind: 'written', published })
    // The next write of this file, a rename and a deletion wait for it.
    await published
  })
  turn.catch(reject)
  return promise
}
