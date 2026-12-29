import { live } from '../live'
import { onCleanup } from '@solidjs/signals'
import type { LibraryDependencies } from '../serviceContracts'
import type { LibraryCommands, LibrarySnapshot } from '../../library/contracts'
import { windowModel } from './model'
/** Borrow project/catalog services; search, dialogs and New project drafts live in Solid. */
export function useNativeLibrary(page: LibraryDependencies) {
  const { library, files, shell } = page
  const workspace = library.workspace
  let active = true
  onCleanup(() => {
    active = false
  })
  const state: LibrarySnapshot = live({
    visible: () => library.visible,
    hub: () => workspace.hub(),
    projects: () => workspace.catalogProjects(),
    libraries: () => workspace.libraries(),
    currentId: () => workspace.project()?.id ?? null,
    icons: () => library.icons,
    catalog: () => workspace.scaffoldCatalog(),
    createRequest: () => library.createRequest,
    catalogBusy: () => workspace.catalogBusy(),
    catalogLabel: () => workspace.catalogLabel(),
    loading: () => workspace.loading(),
    error: () => workspace.error()
  })
  const exists = (id: string) =>
    active && workspace.catalogProjects().some(project => project.id === id)
  const commands: LibraryCommands = {
    openFolder: () => {
      if (active) void shell.withDirtyGuard(() => workspace.openFolder())
    },
    openDroppedFolder: handle => {
      if (active) void shell.withDirtyGuard(() => workspace.openFolder(handle))
    },
    linkDroppedFolder: handle => {
      if (active) void workspace.linkLibrary(handle)
    },
    openFiles: () => {
      if (active) void files.intake.pick()
    },
    openRecent: id => {
      if (exists(id)) void library.openRecent(id)
    },
    linkLibrary: () => {
      if (active) void workspace.linkLibrary()
    },
    favorite: id => {
      if (exists(id)) void workspace.toggleFavorite(id)
    },
    rename: (id, name) => {
      if (exists(id) && name.trim()) void workspace.renameInCatalog(id, name.trim())
    },
    remove: (id, deleteFiles) => {
      if (exists(id)) void library.remove(id, deleteFiles)
    },
    locate: id => {
      if (exists(id)) void workspace.locateProject(id)
    },
    unlink: id => {
      if (active && workspace.libraries().some(library => library.id === id))
        void workspace.unlinkLibrary(id)
    },
    async prepareCreate(signal) {
      if (!active || signal.aborted) return null
      const catalog = await workspace.ensureScaffoldCatalog()
      return active && !signal.aborted ? catalog : null
    },
    consumeCreateRequest: request => {
      if (active && library.createRequest === request) library.consumeCreateRequest(request)
    },
    create: async request =>
      active && !workspace.snapshot().loading
        ? library.create(request)
        : { kind: 'failed', message: 'Wait for the current project to finish opening.' }
  }
  return windowModel(state, commands)
}
