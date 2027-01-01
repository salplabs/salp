import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/editor/ideTabs'

export interface IdeWorldTab extends IdeTabBase {
  kind: 'world'
  /** Project-relative world directory. */
  path: string
}

type IdeWorldTabInput = {
  id?: string
  path: string
  title?: string
}

/** The type of the unsaved blocks of a world in recovery. */
export const WORLD_DRAFT = 'salp-world-cells-v1'

export function createWorldTab(input: IdeWorldTabInput): IdeWorldTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'world',
    path: input.path,
    title: input.title ?? `World · ${titleFromPath(input.path)}`,
    preview: false
  }
}

declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    world: IdeWorldTab
  }
}
