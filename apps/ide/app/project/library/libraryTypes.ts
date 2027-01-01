import type { Accessor } from '@solidjs/signals'
import type { useProjectWorkspace } from '../useProjectWorkspace'
import type { useIdeFileIntake } from '~/files/useIdeFileIntake'
import type { ProjectPackIcon } from './useProjectPackIcons'
import type { ScaffoldOptions } from '@salplabs/ide-runtime/protocol'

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

export type LibraryDependencies = {
  library: {
    readonly workspace: Pick<
      ReturnType<typeof useProjectWorkspace>,
      | 'hub'
      | 'catalogProjects'
      | 'libraries'
      | 'project'
      | 'scaffoldCatalog'
      | 'catalogBusy'
      | 'catalogLabel'
      | 'loading'
      | 'error'
      | 'openFolder'
      | 'linkLibrary'
      | 'toggleFavorite'
      | 'renameInCatalog'
      | 'locateProject'
      | 'unlinkLibrary'
      | 'ensureScaffoldCatalog'
    >
    readonly visible: Accessor<boolean>
    readonly icons: Accessor<Record<string, ProjectPackIcon>>
    readonly createRequest: Accessor<number>
    consumeCreateRequest(request: number): void
    openRecent(id: string): unknown
    remove(id: string, deleteFiles: boolean): unknown
    create(request: LibraryCreateRequest): Promise<CreateProjectResult>
  }
  files: { readonly intake: Pick<ReturnType<typeof useIdeFileIntake>, 'pick'> }
}
