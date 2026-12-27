import {
  createTabId,
  titleFromPath,
  type IdeTabBase,
  type EditorTabLifecycle
} from '~/workbench/editor/ideTabs'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

export interface IdeWorldTab extends IdeTabBase {
  kind: 'world'
  /** Project-relative world directory. */
  path: string
  /** Absolute project root used to confine the retained LevelDB session. */
  projectPath: string
}

type IdeWorldTabInput = {
  id?: string
  path: string
  projectPath: string
  title?: string
}

const worldLifecycle: EditorTabLifecycle = {
  editable: true,
  identity: tab => {
    if (tab.kind !== 'world') throw new Error('World lifecycle received another tab kind.')
    return `world:${normalizeDocumentPath(tab.path)}:${tab.projectPath}`
  }
}

export function createWorldTab(input: IdeWorldTabInput): IdeWorldTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'world',
    path: input.path,
    projectPath: input.projectPath,
    lifecycle: worldLifecycle,
    presentation: { icon: 'i-lucide-globe', primary: true, titlePrefix: 'World' },
    title: input.title ?? `World · ${titleFromPath(input.path)}`,
    preview: false
  }
}

/** A world at the same relative path in another project is another owner. */
export function reuseWorldTab(tab: IdeWorldTab, input: IdeWorldTabInput): boolean {
  return tab.projectPath === input.projectPath
}

declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    world: IdeWorldTab
  }
}
