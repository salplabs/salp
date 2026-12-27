import { EditorState, EditorSelection } from '@codemirror/state'
import { describe, expect, it, vi } from 'vitest'
import { cutEditorSelection, selectedEditorText, writeEditorClipboardText } from './editorClipboard'

describe('editor clipboard helpers', () => {
  it('serializes selected text without invoking a synchronous document command', async () => {
    const state = EditorState.create({
      doc: 'first line\nsecond line',
      extensions: [EditorState.allowMultipleSelections.of(true)],
      selection: EditorSelection.create(
        [EditorSelection.range(0, 5), EditorSelection.range(11, 17)],
        1
      )
    })
    const writeText = vi.fn().mockResolvedValue(undefined)
    expect(selectedEditorText(state)).toBe('first\nsecond')
    await expect(writeEditorClipboardText(selectedEditorText(state), { writeText })).resolves.toBe(
      true
    )
    expect(writeText).toHaveBeenCalledWith('first\nsecond')
  })

  it('returns false when clipboard access is unavailable', async () => {
    await expect(writeEditorClipboardText('text', null)).resolves.toBe(false)
  })

  it('cuts the selection captured before an async clipboard write', () => {
    const capturedSelection = EditorSelection.create([EditorSelection.range(0, 5)])
    const state = EditorState.create({
      doc: 'first second',
      selection: EditorSelection.cursor(6)
    })
    const transaction = cutEditorSelection(state, capturedSelection)
    const nextState = state.update(transaction).state

    expect(nextState.doc.toString()).toBe(' second')
    expect(nextState.selection.main.from).toBe(0)
    expect(nextState.selection.main.to).toBe(0)
  })
})
