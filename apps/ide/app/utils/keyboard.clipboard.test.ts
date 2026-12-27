// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { nativeCopyTarget, nativePasteTarget } from './keyboard'

afterEach(() => {
  document.getSelection()?.removeAllRanges()
  document.body.replaceChildren()
})

function editorWithHover() {
  const editor = document.createElement('div')
  editor.className = 'cm-editor'
  const content = document.createElement('div')
  content.className = 'cm-content'
  content.tabIndex = 0
  content.textContent = 'editor text'
  const hover = document.createElement('div')
  hover.className = 'cm-tooltip cm-tooltip-hover'
  hover.textContent = 'hover documentation'
  editor.append(content, hover)
  document.body.append(editor)
  return { editor, content, hover }
}

describe('native clipboard ownership', () => {
  it('treats selected hover popover text as UI copy even while the editor is focused', () => {
    const { content, hover } = editorWithHover()
    content.focus()
    const range = document.createRange()
    range.selectNodeContents(hover)
    document.getSelection()!.removeAllRanges()
    document.getSelection()!.addRange(range)
    expect(nativeCopyTarget()).toBe(document)
    expect(nativePasteTarget()).toBe(true)
  })

  it('keeps selected CodeMirror document text with the editor clipboard', () => {
    const { content } = editorWithHover()
    content.focus()
    const range = document.createRange()
    range.selectNodeContents(content)
    document.getSelection()!.removeAllRanges()
    document.getSelection()!.addRange(range)
    expect(nativeCopyTarget()).toBeNull()
    expect(nativePasteTarget()).toBe(true)
  })

  it('keeps the editor paste command when a hover link has focus', () => {
    const { hover } = editorWithHover()
    const link = document.createElement('a')
    link.href = '#docs'
    hover.append(link)
    link.focus()
    expect(document.activeElement).toBe(link)
    expect(nativePasteTarget()).toBe(false)
  })

  it('does not claim paste for a visual editor surface', () => {
    const studio = document.createElement('div')
    studio.tabIndex = 0
    document.body.append(studio)
    studio.focus()
    expect(nativePasteTarget()).toBe(false)
  })
})
