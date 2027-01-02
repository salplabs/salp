import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { createTabId, titleFromPath, type IdeTabBase } from '~/workbench/tabs/ideTabs'

export interface IdeMarkdownPreviewTab extends IdeTabBase {
  kind: 'markdown-preview'
  path: string
  sourceDocument: true
}

type IdeMarkdownPreviewTabInput = {
  id?: string
  path: string
  title?: string
  preview?: boolean
}

export function isMarkdownPath(path: string): boolean {
  return /\.m(?:d|arkdown)$/i.test(normalizeDocumentPath(path))
}

export function createMarkdownPreviewTab(input: IdeMarkdownPreviewTabInput): IdeMarkdownPreviewTab {
  return {
    id: input.id ?? createTabId(),
    kind: 'markdown-preview',
    path: input.path,
    sourceDocument: true,
    title: input.title ?? `Preview · ${titleFromPath(input.path)}`,
    preview: input.preview ?? false
  }
}

declare module '~/workbench/tabs/ideTabs' {
  interface ContributedEditorTabs {
    'markdown-preview': IdeMarkdownPreviewTab
  }
}
