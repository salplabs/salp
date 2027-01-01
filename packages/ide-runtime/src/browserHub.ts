/**
 * Narrow browser hub entry for Library / Open Folder cold path.
 * Catalog, FSA hub, and capabilities — no session/LSP/WASM adapters.
 */
export { resolveWebProjectDirectoryHandle, catalogProjectFileSystem } from './webProjectLocation'
export {
  listWebCatalog,
  checkWebCatalogProject,
  takeWebStartup,
  type CheckedWebProject
} from './webCatalog'
export {
  chooseProjectFolder,
  openDirectFolder,
  createOpfsProject,
  importArchiveProject,
  linkProjectsLibrary,
  createLibraryProject,
  unlinkProjectsLibrary,
  openCatalogProject,
  removeCatalogProject,
  renameCatalogProject,
  setCatalogProjectFavorite,
  webHubCapabilities
} from './webProjectHub'

export {
  detectRuntimeKind,
  installRuntimeKind,
  sniffRuntimeKind,
  resetRuntimeKindForTests,
  isFileSystemAccessSupported,
  type SalpRuntimeKind
} from './runtimeKind'
export { hubCapabilities, loadCapabilities } from './hostCapabilities'
export { createHostRuntimePorts } from './runtimePorts'
export {
  scheduleIdleBuildWasmPrefetch,
  shouldSkipBuildWasmPrefetch,
  resetBuildWasmPrefetchForTests,
  type BuildWasmPrefetchOptions
} from './buildWasmPrefetch'
export { setUpFolder, type ConfirmFolderSetup, type FolderSetup } from './folderSetup'
export { getDirectoryHandle } from './catalogStore'
export { aliasKey as projectPathAliasKey } from './directoryListings'
export { dataServerFromQuery, followDataServer } from './dataDevServer'
export { prebootLastWebProject } from './webPreboot'
export { pickProjectDirectory } from './directoryPicker'
export { permissionFromState } from './permissions'

import type { ScaffoldCatalog } from './contracts'
import { detectRuntimeKind } from './runtimeKind'

/**
 * Scaffold catalog loads only when Create Project demands it. Desktop asks the
 * native service: its bundle strips the web-only build WASM.
 */
export async function loadScaffoldCatalog(): Promise<ScaffoldCatalog> {
  if (detectRuntimeKind() === 'tauri') {
    const { loadScaffoldCatalog: load } = await import('./tauriAdapter')
    return load()
  }
  const { loadScaffoldCatalog: load } = await import('./webAdapter')
  return load()
}

export type {
  LinkedLibraryEntry,
  OpenedProject,
  BuildChange,
  ProjectCatalogEntry,
  ProjectFileSystem,
  ProjectPermissionState,
  ProjectHubCapabilities,
  SalpBuildMode,
  SessionConfiguration,
  ScaffoldCatalog,
  ScaffoldOptions,
  ProjectSession,
  ProjectOriginKind
} from './protocolEntry'
