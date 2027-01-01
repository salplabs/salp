import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/editor/ideTabs'

export interface IdeStructureTab extends IdeTabBase {
  kind: 'structure'
  path: string
  mode: 'preview' | 'edit'
}

type IdeStructureTabInput = {
  id?: string
  path: string
  mode?: 'preview' | 'edit'
  title?: string
  preview?: boolean
}

export const structureTitlePrefix = ({ mode }: Pick<IdeStructureTab, 'mode'>) =>
  mode === 'edit' ? 'Edit' : 'Preview'

export function createStructureTab(input: IdeStructureTabInput): IdeStructureTab {
  const mode = input.mode ?? 'preview'
  return {
    id: input.id ?? createTabId(),
    kind: 'structure',
    path: input.path,
    mode,
    title: input.title ?? `${structureTitlePrefix({ mode })} · ${titleFromPath(input.path)}`,
    preview: input.preview ?? mode !== 'edit'
  }
}

/** Preview and edit share a source, but keep distinct pane capabilities. */
export function reuseStructureTab(tab: IdeStructureTab, input: IdeStructureTabInput): boolean {
  return tab.mode === (input.mode ?? 'preview')
}

declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    structure: IdeStructureTab
  }
}
