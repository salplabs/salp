import { createTabId, titleFromPath, type EditorTabBase } from '~/workbench/tabs/editorTabs'

export interface StructureTab extends EditorTabBase {
  kind: 'structure'
  path: string
  mode: 'preview' | 'edit'
}

type StructureTabInput = {
  id?: string
  path: string
  mode?: 'preview' | 'edit'
  title?: string
  preview?: boolean
}

export const structureTitlePrefix = ({ mode }: Pick<StructureTab, 'mode'>) =>
  mode === 'edit' ? 'Edit' : 'Preview'

export function createStructureTab(input: StructureTabInput): StructureTab {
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
export function reuseStructureTab(tab: StructureTab, input: StructureTabInput): boolean {
  return tab.mode === (input.mode ?? 'preview')
}

declare module '~/workbench/tabs/editorTabs' {
  interface ContributedEditorTabs {
    structure: StructureTab
  }
}
