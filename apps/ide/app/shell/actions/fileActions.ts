import type { IdeAction } from './actions'
import { featureKinds } from '~/project/featurePlanning'
import { projectAttentionLabel, selectRecentProjects } from '~/project/library/libraryCatalog'
import type { NotificationSink } from '../notifications/notifications'
import { reportSave } from '~/files/reportSave'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'
import { inProject, editorAvailable as availableIn, type ActiveEditorOptions } from './activeEditor'
import { closeTabActions } from './tabActions'

export interface FileActionOptions extends ActiveEditorOptions {
  workspace: Pick<ReturnType<typeof useProjectWorkspace>, 'catalogProjects' | 'openFolder'>
  openFiles: () => void | Promise<void>
  importFiles: () => void | Promise<void>
  toast: NotificationSink
  withDirtyGuard: (action: () => void | Promise<void>) => Promise<boolean>
  revertActive: () => Promise<void>
  openProjectCreation: () => void
  openRecentProject: (id: string) => void
  showLibrary: () => void
  /** Start the explorer's inline new-file row. */
  newFile?: () => void
  refreshProjectContext: (source?: string) => Promise<void>
  /** Show the Create Feature tab on a feature kind; null keeps the last one. */
  openFeatureStudio: (kind: string | null) => void
  openSettings: () => void
}

/** Opening, saving and closing files and projects, creating and importing files, and settings. */
export function fileActions(
  options: FileActionOptions,
  browserReservesTabKeys: boolean
): IdeAction[] {
  const {
    workspace,
    editor,
    toast,
    withDirtyGuard,
    revertActive,
    openProjectCreation,
    openRecentProject,
    showLibrary,
    newFile,
    openFiles,
    importFiles,
    refreshProjectContext,
    openSettings
  } = options
  const editorAvailable = availableIn(options)
  const saving = async (save: () => void | Promise<void>) => {
    await reportSave(toast, save)
  }

  function openFeatureStudio(kind: string | null) {
    void (async () => {
      await refreshProjectContext()
      options.openFeatureStudio(kind)
    })()
  }

  /** One command per feature kind, e.g. "Create Entity…", from the file definitions. */
  function featureKindActions() {
    return featureKinds().map(kind => ({
      id: `file.createFeature.${kind.id}`,
      title: `Create ${kind.label}…`,
      category: 'File',
      icon: kind.icon,
      keywords: ['new', 'copy', 'duplicate', 'vanilla', kind.id, kind.label.toLowerCase()],
      when: inProject,
      run: () => openFeatureStudio(kind.id)
    }))
  }

  function projectActions(favorites: boolean): IdeAction[] {
    const entries = workspace.catalogProjects().filter(project => !!project.favorite === favorites)
    return selectRecentProjects(entries, favorites ? Infinity : 5).map(project => ({
      // Keep the command stable when a project moves between the menus.
      id: `file.openRecent:${project.id}`,
      title: project.name,
      category: 'File',
      description: projectAttentionLabel(project) ?? undefined,
      keywords: [favorites ? 'favorite' : 'recent', 'project', project.locationKey],
      run: () => openRecentProject(project.id)
    }))
  }

  return [
    {
      id: 'file.openFiles',
      title: 'Open Files…',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Open',
      icon: 'i-lucide-file-input',
      defaultKeybind: { key: 'o', primary: true },
      run: openFiles
    },
    {
      id: 'file.openFolder',
      title: 'Open Folder…',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Open',
      icon: 'i-lucide-folder-open',
      defaultKeybind: { key: 'o', primary: true, shift: true },
      run: async () => {
        await withDirtyGuard(() => workspace.openFolder())
      }
    },
    ...(newFile
      ? [
          {
            id: 'file.newFile',
            title: 'New File…',
            category: 'File',
            menuGroup: 'File',
            menuSection: 'Open',
            icon: 'i-lucide-file-plus',
            defaultKeybind: { key: 'n', primary: true },
            keywords: ['create', 'file', 'blank'],
            when: inProject,
            run: () => newFile()
          }
        ]
      : []),
    {
      id: 'file.newProject',
      title: 'New Project…',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Open',
      icon: 'i-lucide-file-plus-2',
      run: () => openProjectCreation()
    },
    {
      id: 'file.openFavorites',
      title: 'Favorites',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Open',
      icon: 'i-lucide-star',
      submenu: () => [{ id: 'file.favoriteProjects', actions: projectActions(true) }]
    },
    {
      id: 'file.openRecent',
      title: 'Open Recent',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Open',
      icon: 'i-lucide-history',
      submenu: () => [
        { id: 'file.recentProjects', actions: projectActions(false) },
        {
          id: 'file.library',
          actions: [
            {
              id: 'file.manageProjects',
              title: 'Project Library',
              category: 'File',
              icon: 'i-lucide-library',
              run: showLibrary
            }
          ]
        }
      ]
    },
    {
      id: 'file.save',
      title: 'Save',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Save',
      icon: 'i-lucide-save',
      defaultKeybind: { key: 's', primary: true },
      when: editorAvailable,
      run: () => saving(() => editor()?.saveActive())
    },
    {
      id: 'file.saveWithoutFormatting',
      title: 'Save without Formatting',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Save',
      icon: 'i-lucide-save',
      defaultKeybind: { key: 'k', primary: true, second: { key: 's' } },
      when: ctx => editorAvailable(ctx) && !!editor()?.saveActiveWithoutFormatting,
      run: () => saving(() => editor()?.saveActiveWithoutFormatting?.())
    },
    {
      id: 'file.saveAll',
      title: 'Save All',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Save',
      icon: 'i-lucide-save-all',
      defaultKeybind: { key: 's', primary: true, shift: true },
      when: ctx => editorAvailable(ctx) && ctx.dirtyCount > 0,
      run: () => saving(() => editor()?.saveAll())
    },
    {
      id: 'file.revert',
      title: 'Revert',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Save',
      icon: 'i-lucide-rotate-ccw',
      when: editorAvailable,
      disabled: () => !editor()?.canRevertActive?.(),
      run: () => revertActive()
    },
    ...closeTabActions(options, browserReservesTabKeys),
    {
      id: 'pack.import',
      title: 'Import Files or Project…',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Import',
      icon: 'i-lucide-package-open',
      run: importFiles
    },
    {
      id: 'file.createFeature',
      title: 'Create Feature…',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Create',
      icon: 'i-lucide-file-plus',
      keywords: ['feature', 'new', 'copy', 'vanilla', 'entity', 'item', 'block'],
      when: inProject,
      run: () => openFeatureStudio(null)
    },
    ...featureKindActions(),
    {
      id: 'work.settings',
      title: 'Settings…',
      category: 'File',
      menuGroup: 'File',
      menuSection: 'Preferences',
      icon: 'i-lucide-settings',
      defaultKeybind: { key: ',', primary: true },
      run: openSettings
    }
  ]
}
