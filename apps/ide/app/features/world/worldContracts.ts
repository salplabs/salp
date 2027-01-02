import { createTabId, titleFromPath, type EditorTabBase } from '~/workbench/tabs/editorTabs'

export interface WorldTab extends EditorTabBase {
  kind: 'world'
  /** Project-relative world directory. */
  path: string
}

type WorldTabInput = {
  id?: string
  path: string
  title?: string
}

/** The type of the unsaved blocks of a world in recovery. */
export const WORLD_DRAFT = 'salp-world-cells-v1'

export function createWorldTab(input: WorldTabInput): WorldTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'world',
    path: input.path,
    title: input.title ?? `World · ${titleFromPath(input.path)}`,
    preview: false
  }
}

declare module '~/workbench/tabs/editorTabs' {
  interface ContributedEditorTabs {
    world: WorldTab
  }
}
