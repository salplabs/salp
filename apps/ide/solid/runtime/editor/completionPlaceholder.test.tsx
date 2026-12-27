import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { completionDocumentationPlaceholder } from '@salpland/codemirror-lsp'
import { describe, expect, it } from 'vitest'
import { completionLoadingPlaceholder } from './completionPlaceholder'

describe('completionLoadingPlaceholder', () => {
  it('renders the shared loading state and disposes it', () => {
    const view = new EditorView({
      state: EditorState.create({ extensions: [completionLoadingPlaceholder] })
    })
    try {
      const placeholder = view.state.facet(completionDocumentationPlaceholder)(view)
      const status = placeholder.dom.querySelector('[role=status]')
      expect(status?.getAttribute('aria-label')).toBe('Loading documentation')
      expect(placeholder.dom.querySelectorAll('[data-skeleton-row]')).toHaveLength(3)
      placeholder.destroy?.()
      expect(placeholder.dom.childElementCount).toBe(0)
    } finally {
      view.destroy()
    }
  })
})
