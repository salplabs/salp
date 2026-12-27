import type {
  LinkedLibraryEntry,
  ProjectCatalogEntry,
  ProjectHubCapabilities,
  ScaffoldCatalog
} from '@salpland/ide-runtime/protocol'
import type { CreateProjectResult, LibraryCreateRequest } from '../../app/utils/libraryTypes'
import type { ProjectPackIcon } from '../../app/composables/useProjectPackIcons'
import type { WindowModel } from '../windows/contracts'

export type LibrarySnapshot = {
  visible: boolean
  hub: ProjectHubCapabilities
  projects: ProjectCatalogEntry[]
  libraries: LinkedLibraryEntry[]
  currentId: string | null
  icons: Record<string, ProjectPackIcon>
  catalog: ScaffoldCatalog | null
  createRequest: number
  catalogBusy: boolean
  catalogLabel: string | null
  loading: boolean
  error: string | null
}
export type LibraryCommands = {
  openFolder(): void
  /** Browser builds only: a directory handle dropped onto the library. */
  openDroppedFolder(handle: FileSystemDirectoryHandle): void
  linkDroppedFolder(handle: FileSystemDirectoryHandle): void
  openFiles(): void
  openRecent(id: string): void
  linkLibrary(): void
  favorite(id: string): void
  rename(id: string, name: string): void
  remove(id: string, deleteFiles: boolean): void
  /** Desktop only: pick the new folder of a project whose folder went missing. */
  locate(id: string): void
  unlink(id: string): void
  prepareCreate(signal: AbortSignal): Promise<ScaffoldCatalog | null>
  consumeCreateRequest(request: number): void
  /** Resolves once the project opened, failed or was cancelled. */
  create(request: LibraryCreateRequest): Promise<CreateProjectResult>
}
export type LibraryModel = WindowModel<LibrarySnapshot, LibraryCommands>
