import {
  createTabId,
  titleFromPath,
  type IdeTabBase,
  type EditorTabLifecycle
} from '~/workbench/editor/ideTabs'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'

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

function lifecycle(path: string, mode: IdeStructureTab['mode']): EditorTabLifecycle {
  return {
    // A jigsaw definition opens as a preview of its assembly, but edits its files.
    editable: mode === 'edit' || !/\.mcstructure$/i.test(path),
    retainOnRename: true,
    identity: tab => {
      if (tab.kind !== 'structure')
        throw new Error('Structure lifecycle received another tab kind.')
      return `structure:${normalizeDocumentPath(tab.path)}:${tab.mode}`
    }
  }
}

export function createStructureTab(input: IdeStructureTabInput): IdeStructureTab {
  const mode = input.mode ?? 'preview'
  const titlePrefix = mode === 'edit' ? 'Edit' : 'Preview'
  return {
    id: input.id ?? createTabId(),
    kind: 'structure',
    path: input.path,
    mode,
    lifecycle: lifecycle(input.path, mode),
    presentation: { icon: 'i-lucide-blocks', primary: true, titlePrefix },
    title: input.title ?? `${titlePrefix} · ${titleFromPath(input.path)}`,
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
