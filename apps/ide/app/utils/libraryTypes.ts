import type { ScaffoldOptions } from '@salpland/ide-runtime/protocol'

export type LibraryCreateDestination = 'opfs' | 'native' | 'library'

/** How a New project request ended; a failure keeps the window and its draft open. */
export type CreateProjectResult =
  | { kind: 'created' }
  /** The folder picker or unsaved-changes question was dismissed, or another project opened. */
  | { kind: 'cancelled' }
  | { kind: 'failed'; message: string }

export type LibraryCreateRequest = ScaffoldOptions & {
  destination: LibraryCreateDestination
  libraryId?: string
}
