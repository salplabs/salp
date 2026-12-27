import { highlightingFor } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { tags } from '@lezer/highlight'
import { describe, expect, it } from 'vitest'
import { editorSelectionBackground, editorThemeExtension } from './editorTheme'

function highlightClass(
  mode: 'light' | 'dark',
  tag: Parameters<typeof highlightingFor>[1][number]
) {
  const state = EditorState.create({
    extensions: [editorThemeExtension(mode)]
  })
  return highlightingFor(state, [tag])
}

describe('editor themes', () => {
  it('provides syntax styles for light and dark modes', () => {
    for (const mode of ['light', 'dark'] as const) {
      expect(highlightClass(mode, tags.keyword)).toBeTruthy()
      expect(highlightClass(mode, tags.string)).toBeTruthy()
      expect(highlightClass(mode, tags.comment)).toBeTruthy()
    }
  })

  it('uses distinct syntax variants for light and dark modes', () => {
    expect(highlightClass('light', tags.keyword)).not.toBe(highlightClass('dark', tags.keyword))
  })

  it('uses distinct styles for JSON properties, values, and literals', () => {
    for (const mode of ['light', 'dark'] as const) {
      const styles = [
        highlightClass(mode, tags.propertyName),
        highlightClass(mode, tags.string),
        highlightClass(mode, tags.number),
        highlightClass(mode, tags.bool),
        highlightClass(mode, tags.null)
      ]
      expect(new Set(styles).size).toBe(styles.length)
    }
  })

  it('provides a visible non-color-mix selection fallback', () => {
    expect(editorSelectionBackground.light).toContain('rgb(')
    expect(editorSelectionBackground.dark).toContain('rgb(')
    expect(editorSelectionBackground.light).not.toBe(editorSelectionBackground.dark)
  })
})
