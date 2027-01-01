import { isVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { openerSupports } from '~/files/fileOpeners'
import { isOpenedFilePath } from '~/files/openedFiles'
import type { FileOpenerDefinition } from '~/files/fileOpeners'
import type {
  EditorAction,
  EditorActionGroup,
  LocalActionContext,
  LocalActionHandler
} from './editorActions'

function markActionRequiresEditorFocus(action: EditorAction): EditorAction {
  const marked: EditorAction = {
    ...action,
    requiresEditorFocus: true
  }
  const submenu = action.submenu
  if (submenu) {
    marked.submenu =
      typeof submenu === 'function'
        ? () => markGroupsRequiresEditorFocus(submenu())
        : markGroupsRequiresEditorFocus(submenu)
  }
  return marked
}

export function markGroupsRequiresEditorFocus(groups: EditorActionGroup[]): EditorActionGroup[] {
  return groups.map(group => ({
    ...group,
    actions: group.actions.map(markActionRequiresEditorFocus),
    ...(group.entries
      ? {
          entries: group.entries.map(entry =>
            'type' in entry ? entry : markActionRequiresEditorFocus(entry)
          )
        }
      : {})
  }))
}

export type RuntimeLocalActionInput = LocalActionContext & {
  openers?: readonly FileOpenerDefinition[]
  onReloadPreview?: LocalActionHandler
}

type OpenWithAction = {
  groupId: string
  label: string
  actionId: string
  title: string
  icon: string
  keywords: string[]
  tooltip?: (path: string) => string
}

/** One expanded "open this file in another editor" action for the tab bar. */
function openWithGroup(
  path: string,
  options: OpenWithAction,
  run: (path: string) => void | Promise<void>
): EditorActionGroup[] {
  return [
    {
      id: options.groupId,
      label: options.label,
      displayMode: 'expanded',
      actions: [
        {
          id: options.actionId,
          title: options.title,
          ...(options.tooltip ? { tooltip: options.tooltip(path) } : {}),
          icon: options.icon,
          category: options.label,
          keywords: options.keywords,
          run: () => run(path)
        }
      ]
    }
  ]
}

function diffActions(context: LocalActionContext): EditorActionGroup[] {
  const tab = context.activeTab
  const open = context.onOpenSource
  if (tab?.kind !== 'diff' || !open) return []
  return openWithGroup(
    tab.path,
    {
      groupId: 'diff.source',
      label: 'Diff Editor',
      actionId: 'diff.openSource',
      title: 'Open File',
      tooltip: path => `Open ${path}`,
      icon: 'i-lucide-file-code-2',
      keywords: ['diff', 'source', 'file', 'open']
    },
    open
  )
}

/** Source-tab shortcuts are declared by their opener, including eligibility. */
function contributedOpenActions(context: RuntimeLocalActionInput): EditorActionGroup[] {
  const tab = context.activeTab
  const open = context.onOpenWith
  if (tab?.kind !== 'file' || !open) return []
  return (context.openers ?? []).flatMap(opener => {
    const action = opener.sourceAction
    if (
      !action ||
      !(
        context.supportsFileOpener?.(opener.id, tab.path) ??
        openerSupports([opener], opener.id, tab.path)
      )
    )
      return []
    return openWithGroup(
      tab.path,
      {
        groupId: `${opener.id}.editor`,
        label: action.category,
        actionId: action.id,
        title: action.title,
        icon: opener.icon,
        keywords: action.keywords ?? []
      },
      path => open({ openerId: opener.id, path })
    )
  })
}

/** Files shown from outside the project: vanilla resources and standalone opened files. */
function isExternalFilePath(path: string): boolean {
  return isVanillaResourcePath(path) || isOpenedFilePath(path)
}

/** One shared "import a copy into the project" tab action for every external file editor. */
export function externalImportGroups(
  path: string,
  importFile: (path: string) => Promise<void>,
  onError: (cause: unknown) => void
): EditorActionGroup[] {
  if (!isExternalFilePath(path)) return []
  return [
    {
      id: 'external-import',
      actions: [
        {
          id: 'external.importFile',
          title: 'Import file',
          tooltip: 'Import',
          icon: 'i-lucide-import',
          keywords: ['import', 'copy', 'project', 'external', 'vanilla'],
          run: async () => {
            try {
              await importFile(path)
            } catch (cause) {
              onError(cause)
            }
          }
        }
      ]
    }
  ]
}

/** Build the only runtime action context, including file-type-gated preview callbacks. */
export function createRuntimeLocalActionGroups(
  input: RuntimeLocalActionInput
): EditorActionGroup[] {
  return markGroupsRequiresEditorFocus([...diffActions(input), ...contributedOpenActions(input)])
}
