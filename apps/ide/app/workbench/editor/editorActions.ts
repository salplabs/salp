import type { IdeAction, IdeActionEntry, IdeActionGroup } from '~/shell/actions/actions'
import type { PaneCommands } from './editorRegistry'
import type { IdeTab } from '~/workbench/tabs/ideTabs'

/** Editor-facing aliases for the app-wide Action API. */
export type EditorAction = IdeAction
type EditorActionEntry = IdeActionEntry
export type EditorActionGroup = IdeActionGroup

export type LocalActionHandler = () => void | Promise<void>
export type LocalActionContext = {
  activeTab?: IdeTab | null
  path?: string | null
  /** Override opener gates for a host with a ready file-type map. */
  supportsFileOpener?: (id: string, path: string) => boolean
  onOpenSource?: (path: string) => void | Promise<void>
  onOpenWith?: (request: { openerId: string; path: string }) => void | Promise<void>
  pane?: PaneCommands
}

export function resolveEditorActionEntries(group: EditorActionGroup): EditorActionEntry[] {
  const entries = group.entries ?? group.actions
  const result: EditorActionEntry[] = []
  for (const entry of entries) {
    if ('type' in entry) {
      if (result.length && !('type' in result[result.length - 1]!)) result.push(entry)
      continue
    }
    if (entry.surfaces?.tabBar === false) continue
    result.push(entry)
  }
  const last = result.at(-1)
  if (last && 'type' in last && last.type === 'divider') result.pop()
  return result
}

export {
  resolveActionGroups,
  resolveActionValue,
  flattenActionGroups
} from '~/shell/actions/actions'
export { keybindParts } from '~/shell/actions/keybinds'
