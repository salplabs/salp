import { fileCategory } from '~/files/editorDefaults'
import { documentResourceFor } from '~/workbench/editor/editorBindings'
import { defineDocumentEditor } from '~/workbench/studio/ui/documentEditor'
import {
  createMarkdownPreviewTab,
  isMarkdownPath,
  type IdeMarkdownPreviewTab
} from '../markdownContracts'
import type { MarkdownPreviewProps } from './MarkdownPreview'

export const markdownPreviewEditor = defineDocumentEditor<
  IdeMarkdownPreviewTab,
  MarkdownPreviewProps
>({
  kind: 'markdown-preview',
  title: 'Markdown Preview',
  icon: 'i-mdi-language-markdown',
  actionId: 'explorer.markdownPreview',
  category: fileCategory('markdown', 'Markdown', 'file-text', {
    order: 35,
    balanced: 'text',
    artist: 'markdown-preview',
    matches: ({ path }) => isMarkdownPath(path),
    sample: { path: 'README.md' }
  }),
  createTab: createMarkdownPreviewTab,
  async load() {
    const { MarkdownPreview } = await import('./MarkdownPreview')
    return {
      component: MarkdownPreview,
      props: ({ tab, session }, emit) => ({
        filePath: tab.path,
        text: documentResourceFor(session)?.source.value ?? '',
        onOpenPath: path => emit({ type: 'open-path', path }),
        onOpenSource: () => emit({ type: 'open-source', path: tab.path }),
        onOpenSourceBeside: () =>
          emit({ type: 'open-with', openerId: 'text', path: tab.path, split: true })
      })
    }
  }
})
