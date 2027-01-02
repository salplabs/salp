import { isNotFound } from './notFound'
import type { WorkspaceController } from '@salplabs/ide-core/workspace'

/** What the writer asks a document while it saves it. */
export type SavedDocument = {
  /** A running save keeps the file from being moved. */
  readonly path: string
  /** Null means missing, undefined means the read failed. */
  authorizeWrite(disk: string | null | undefined): boolean
  snapshot(): { readonly source: string }
}

/** A binary file, which keeps its conflicts to itself. */
export type SavedBinary = {
  readonly path: string
  /** Throws if the file on disk isn't what the edits are based on. */
  checkDisk?(): Promise<void>
  hasNewerEdits?(): boolean
}

type DiskResult<C> = { kind: 'written' } | { kind: 'conflict'; disk: C | null }

/** Check under the path reservation. An unreadable file can never be replaced. */
export async function checkDisk<C>(
  read: () => Promise<C | null>,
  authorizeWrite: (disk: C | null | undefined) => boolean,
  draft: C
): Promise<{ kind: 'conflict'; disk: C | null } | null> {
  let disk: C | null
  try {
    disk = await read()
  } catch (cause) {
    const missing = isNotFound(cause)
    if (authorizeWrite(missing ? null : undefined) && missing) return null
    throw cause
  }
  return authorizeWrite(disk) || disk === draft ? null : { kind: 'conflict', disk }
}

/** A save holds its path until publication. Only file sync needs the earlier disk result. */
export type SaveResult<C = string> = {
  /** Update the watcher's baseline even if publication subsequently fails. */
  onDisk: Promise<DiskResult<C>>
  /** All consumers have the change, or a conflict prevented the write. */
  published: Promise<DiskResult<C>>
}

/** Where files are stored: in the open project, or where the user opened them without one. */
type DocumentStorage = {
  controller: Pick<WorkspaceController, 'write'>
  /** Null if the file doesn't exist. */
  read(path: string): Promise<string | null>
  write(path: string, text: string): Promise<void>
  publish(path: string, text: string, created: boolean): Promise<void>
  failed?(error: unknown): never
}

/** Writes the text of a document. The document changes its own state with the result. */
export function saveDocument(
  document: SavedDocument,
  text: string,
  storage: DocumentStorage
): SaveResult {
  const { path } = document
  const diskResult = Promise.withResolvers<DiskResult<string>>()
  async function save(): Promise<DiskResult<string>> {
    let created = false
    const conflict = await checkDisk(
      () => storage.read(path),
      disk => {
        created = disk === null
        return document.authorizeWrite(disk)
      },
      text
    )
    if (conflict) return conflict
    await storage.write(path, text)
    const result = { kind: 'written' } as const
    diskResult.resolve(result)
    await storage.publish(path, text, created)
    return result
  }
  const published = storage.controller.write(
    path,
    storage.failed ? () => save().catch(storage.failed) : save
  )
  // Admission, read failures and conflicts end both stages together.
  void published.then(diskResult.resolve, diskResult.reject)
  void diskResult.promise.catch(() => {})
  return { onDisk: diskResult.promise, published }
}
