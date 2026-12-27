import { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { describe, expect, it } from 'vite-plus/test'
import { docToHTML, withContext } from './text'

describe('language service documentation', () => {
  it('escapes plaintext and honors the content kind supplied by the server', () => {
    expect(docToHTML('<tag> & value\nnext', 'plaintext')).toBe('&lt;tag> &amp; value<br>next')
    expect(docToHTML({ kind: 'plaintext', value: '**literal**' }, 'markdown')).toBe('**literal**')
    expect(docToHTML({ kind: 'markdown', value: '**strong**' }, 'plaintext')).toBe(
      '<p><strong>strong</strong></p>\n'
    )
  })

  it('renders GFM tables, lists and links synchronously', () => {
    const html = docToHTML(
      '- One\n- Two\n\n[Docs](https://example.com)\n\n| Key | Value |\n| --- | --- |\n| ok | true |',
      'markdown'
    )
    expect(html).toContain('<li>One</li>')
    expect(html).toContain('<a href="https://example.com">Docs</a>')
    expect(html).toContain('<table>')
    expect(html).toContain('<td>true</td>')
  })

  it('highlights fenced code in the editor context and releases that context afterwards', () => {
    const language = StreamLanguage.define({
      token(stream) {
        if (stream.match('if')) return 'keyword'
        stream.next()
        return null
      }
    })
    const state = EditorState.create({
      extensions: [
        language,
        syntaxHighlighting(HighlightStyle.define([{ tag: tags.keyword, class: 'doc-keyword' }]))
      ]
    })
    const source = '```test\nif <unsafe>\n```'
    const html = withContext(
      { state } as EditorView,
      name => (name === 'test' ? language : null),
      () => docToHTML(source, 'markdown')
    )
    expect(html).toContain('<span class="doc-keyword">if</span>')
    expect(html).toContain('&lt;unsafe>')
    expect(docToHTML(source, 'markdown')).not.toContain('doc-keyword')
  })
})
