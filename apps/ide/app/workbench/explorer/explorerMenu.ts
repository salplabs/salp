import { isProjectPathEqualOrUnder, joinProjectPath } from '@salplabs/ide-runtime/browser/shell'
import { treeRenameKey } from '@salplabs/ui'
import {
  extensionFileActions,
  extensionFileOpeners,
  runExtensionFileAction
} from '~/extensions/uiFileContributions'
import { textureCreateTargetForPath } from '~/workbench/creation/textureCreateTarget'
import { createFileOpenActions } from '~/files/fileOpeners'
import type { ActionKeybind } from '~/shell/actions/actions'
import { displayKeybindParts } from '~/shell/actions/keybinds'
import { bedrockFileType } from '~/files/bedrockFileTypes'
import type { IdeMenuItem, IdeMenuSections } from '~/shell/menus/contextMenu'
import type { FileTreeEntry } from './fileTree'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import type { ExplorerHost } from './explorerHost'
import type { useExplorerTree } from './useExplorerTree'
import type { useExplorerDelete } from './useExplorerDelete'
import { structureDirectoryFor, type useExplorerNaming } from './useExplorerNaming'
import type { useExplorerTransfers } from './useExplorerTransfers'

const kb = (bind: ActionKeybind) => displayKeybindParts(bind)

type MenuCommands = Pick<ReturnType<typeof useExplorerNaming>, 'startCreate' | 'startRename'> &
  Pick<ReturnType<typeof useExplorerDelete>, 'requestDelete'> &
  Pick<
    ReturnType<typeof useExplorerTransfers>,
    'setClipboard' | 'canPasteInto' | 'paste' | 'duplicate'
  > & {
    copyPaths(entries: readonly FileTreeEntry[], relative: boolean): Promise<void>
  }

/** The context menu of the explorer. Returns the function that builds it for a target. */
export function createExplorerMenu(
  context: {
    host: ExplorerHost
    tree: Pick<ReturnType<typeof useExplorerTree>, 'collapseAll' | 'refresh'>
    reportError(title: string, error: unknown): void
  },
  commands: MenuCommands
) {
  const { host, tree, reportError } = context
  const {
    startCreate,
    startRename,
    requestDelete,
    setClipboard,
    canPasteInto,
    paste,
    duplicate,
    copyPaths
  } = commands

  function openWithItems(entry: FileTreeEntry): IdeMenuItem[] {
    if (entry.kind !== 'file') return []
    const actions = createFileOpenActions(
      {
        path: entry.path,
        fileType: bedrockFileType(entry.path),
        behaviorPackRoot: host.packRoots.behaviorPack
      },
      editorCatalog().openers,
      (opener, path) => host.openWith(opener.id, path)
    )
    return [
      ...actions.map(action => ({
        label: typeof action.title === 'function' ? action.title() : action.title,
        icon: typeof action.icon === 'function' ? action.icon() : action.icon,
        onSelect: () => action.run?.()
      })),
      ...extensionFileOpeners(entry.path).map(opener => ({
        label: opener.title,
        icon: opener.icon,
        onSelect: () =>
          void Promise.resolve(host.openWith(opener.id, entry.path)).catch(err =>
            reportError(`Could not open with ${opener.title}`, err)
          )
      }))
    ]
  }

  /** Extension actions for one file, such as unwrapping a Blockbench project. */
  function extensionActionItems(entry: FileTreeEntry, placement?: 'open'): IdeMenuItem[] {
    if (entry.kind !== 'file') return []
    return extensionFileActions(entry.path)
      .filter(action => action.placement === placement)
      .map(action => ({
        label: action.title,
        icon: action.icon,
        onSelect: () =>
          void runExtensionFileAction(action.id, entry.path).catch(err =>
            reportError(`Could not run ${action.title}`, err)
          )
      }))
  }

  /** Asset creators that apply in this directory; others stay out of the menu. */
  function createItems(directory: string): IdeMenuItem[] {
    const structureDirectory = structureDirectoryFor(host, directory)
    const behaviorPack = host.packRoots.behaviorPack ?? 'BP'
    const jigsawRoot = joinProjectPath(behaviorPack, 'worldgen/structures')
    const jigsawDirectory = isProjectPathEqualOrUnder(directory, jigsawRoot)
      ? directory
      : directory === behaviorPack || directory === joinProjectPath(behaviorPack, 'worldgen')
        ? jigsawRoot
        : null
    const worldDirectory = host.worldRoots.find(root => root === directory) ?? null
    return [
      {
        label: 'New Texture…',
        icon: 'i-lucide-image-plus',
        onSelect: () =>
          host.createTexture(
            textureCreateTargetForPath(directory || '', 'directory', host.packRoots)
          )
      },
      ...(structureDirectory
        ? [
            {
              label: 'New Structure…',
              icon: 'i-lucide-box',
              onSelect: () => host.createStructure(structureDirectory)
            }
          ]
        : []),
      ...(jigsawDirectory
        ? [
            {
              label: 'New Jigsaw Structure…',
              icon: 'i-lucide-puzzle',
              onSelect: () => host.createJigsaw(jigsawDirectory)
            }
          ]
        : []),
      ...(worldDirectory
        ? [
            {
              label: 'New World…',
              icon: 'i-lucide-globe-2',
              onSelect: () => host.createWorld(worldDirectory)
            }
          ]
        : [])
    ]
  }

  function newItems(directory: string): IdeMenuItem[] {
    return [
      {
        label: 'New File…',
        icon: 'i-lucide-file-plus',
        onSelect: () => void startCreate('file', directory)
      },
      {
        label: 'New Folder…',
        icon: 'i-lucide-folder-plus',
        onSelect: () => void startCreate('directory', directory)
      },
      ...createItems(directory)
    ]
  }

  function revealItem(target: FileTreeEntry): IdeMenuItem[] {
    if (!host.revealInFileManager) return []
    return [
      {
        label: 'Reveal in File Manager',
        icon: 'i-lucide-external-link',
        onSelect: () =>
          void host
            .revealInFileManager?.(target.path)
            .catch(err => reportError('Could not reveal path', err))
      }
    ]
  }

  function pasteItem(target: FileTreeEntry | null): IdeMenuItem {
    return {
      label: 'Paste',
      icon: 'i-lucide-clipboard-paste',
      kbds: kb({ key: 'v', primary: true }),
      quick: true,
      disabled: !canPasteInto(target),
      onSelect: () => void paste(target)
    }
  }

  function clipboardItems(subjects: readonly FileTreeEntry[], target: FileTreeEntry) {
    return [
      {
        label: 'Cut',
        icon: 'i-lucide-scissors',
        kbds: kb({ key: 'x', primary: true }),
        quick: true,
        onSelect: () => setClipboard(subjects, 'cut')
      },
      {
        label: 'Copy',
        icon: 'i-lucide-copy',
        kbds: kb({ key: 'c', primary: true }),
        quick: true,
        onSelect: () => setClipboard(subjects, 'copy')
      },
      pasteItem(target)
    ] satisfies IdeMenuItem[]
  }

  function duplicateItems(target: FileTreeEntry): IdeMenuItem[] {
    const featureDuplicate = host.duplicateFeature
    const featureLabel = target.kind === 'file' ? featureDuplicate?.labelOf(target.path) : null
    return [
      {
        label: 'Duplicate',
        icon: 'i-lucide-copy-plus',
        quick: true,
        onSelect: () => void duplicate(target)
      },
      ...(featureDuplicate && featureLabel
        ? [
            {
              label: `Duplicate ${featureLabel}…`,
              icon: 'i-lucide-boxes',
              onSelect: () => void featureDuplicate.show(target.path)
            }
          ]
        : [])
    ]
  }

  function pathItems(subjects: readonly FileTreeEntry[]): IdeMenuItem[] {
    const plural = subjects.length > 1 ? 's' : ''
    return [
      {
        label: `Copy Path${plural}`,
        icon: 'i-lucide-link',
        kbds: kb({ key: 'c', primary: true, alt: true }),
        onSelect: () => void copyPaths(subjects, false)
      },
      {
        label: `Copy Relative Path${plural}`,
        icon: 'i-lucide-link-2',
        kbds: kb({ key: 'c', primary: true, alt: true, shift: true }),
        onSelect: () => void copyPaths(subjects, true)
      }
    ]
  }

  function editItems(target: FileTreeEntry): IdeMenuItem[] {
    return [
      {
        label: 'Rename…',
        icon: 'i-lucide-pencil',
        kbds: kb({ key: treeRenameKey() }),
        quick: true,
        onSelect: () => startRename(target)
      },
      deleteItem([target])
    ]
  }

  function deleteItem(subjects: readonly FileTreeEntry[]): IdeMenuItem {
    return {
      label: subjects.length > 1 ? `Delete ${subjects.length} Items` : 'Delete',
      icon: 'i-lucide-trash-2',
      color: 'error',
      kbds: kb({ key: 'delete' }),
      quick: true,
      onSelect: () => void requestDelete(subjects)
    }
  }

  function fileMenu(target: FileTreeEntry): IdeMenuSections {
    const openWith = openWithItems(target)
    return [
      [
        {
          label: 'Open',
          icon: 'i-lucide-file',
          onSelect: () => host.openFile(target.path, { preview: false })
        },
        {
          label: 'Open to the Side',
          icon: 'i-lucide-columns-2',
          kbds: kb({ key: 'enter', alt: true }),
          onSelect: () => host.openFile(target.path, { preview: false, side: true })
        },
        ...(openWith.length > 0
          ? [{ label: 'Open With', icon: 'i-lucide-panels-top-left', children: [openWith] }]
          : []),
        ...(host.featureGroups
          ? [
              {
                label: 'Open as Feature Group…',
                icon: 'i-lucide-layers',
                onSelect: () => host.featureGroups!.open(target.path)
              }
            ]
          : []),
        ...extensionActionItems(target, 'open')
      ],
      extensionActionItems(target),
      [...clipboardItems([target], target), ...duplicateItems(target)],
      [...pathItems([target]), ...revealItem(target)],
      editItems(target)
    ]
  }

  function directoryMenu(target: FileTreeEntry): IdeMenuSections {
    return [
      newItems(target.path),
      [
        {
          label: 'Find in Folder…',
          icon: 'i-lucide-text-search',
          kbds: kb({ key: 'f', alt: true, shift: true }),
          onSelect: () => host.findInFolder(target.path)
        },
        ...revealItem(target)
      ],
      [...clipboardItems([target], target), ...duplicateItems(target)],
      pathItems([target]),
      editItems(target)
    ]
  }

  function selectionMenu(target: FileTreeEntry, selection: readonly FileTreeEntry[]) {
    return [
      clipboardItems(selection, target),
      pathItems(selection),
      [deleteItem(selection)]
    ] satisfies IdeMenuSections
  }

  function emptyMenu(): IdeMenuSections {
    return [
      newItems(''),
      [pasteItem(null)],
      [
        { label: 'Refresh', icon: 'i-lucide-refresh-cw', onSelect: () => void tree.refresh() },
        {
          label: 'Collapse All',
          icon: 'i-lucide-list-chevrons-down-up',
          onSelect: () => tree.collapseAll()
        }
      ]
    ]
  }

  /** One fixed menu per target kind: a file, a folder, a multi-selection, or empty space. */
  function contextMenu(
    target: FileTreeEntry | null,
    selection: readonly FileTreeEntry[]
  ): IdeMenuSections {
    if (!host.fs) return []
    const multi =
      target !== null && selection.length > 1 && selection.some(entry => entry.path === target.path)
    const sections = !target
      ? emptyMenu()
      : multi
        ? selectionMenu(target, selection)
        : target.kind === 'directory'
          ? directoryMenu(target)
          : fileMenu(target)
    return sections.filter(section => section.length > 0)
  }

  return contextMenu
}
