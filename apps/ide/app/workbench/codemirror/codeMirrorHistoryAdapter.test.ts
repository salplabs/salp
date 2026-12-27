import { EditorState } from '@codemirror/state'
import { describe, expect, it, vi } from 'vitest'
import {
  createCodeMirrorHistoryAdapter,
  historyGroupKind,
  runCodeMirrorHistory,
  type CodeMirrorHistoryResource
} from './codeMirrorHistoryAdapter'

function transactionFor(userEvent: string) {
  return EditorState.create({ doc: '' }).update({
    changes: { from: 0, insert: 'x' },
    userEvent
  })
}

function viewUpdateFor(userEvent: string) {
  const transaction = transactionFor(userEvent)
  return {
    transactions: [transaction],
    docChanged: true,
    selectionSet: true
  } as never
}

describe('CodeMirror history adapter', () => {
  it('classifies only continuous typing and deletion as groupable input', () => {
    expect(historyGroupKind([transactionFor('input.type')])).toBe('typing')
    expect(historyGroupKind([transactionFor('delete.backward')])).toBe('deletion')
    expect(historyGroupKind([transactionFor('input.paste')])).toBeNull()
  })

  it('does not consume undo or redo when the shared resource has no operation', () => {
    const undo = vi.fn()
    const redo = vi.fn()
    const resource: CodeMirrorHistoryResource = {
      history: { canUndo: false, canRedo: false },
      undo,
      redo
    }

    expect(runCodeMirrorHistory(resource, 'undo')).toBe(false)
    expect(runCodeMirrorHistory(resource, 'redo')).toBe(false)
    expect(undo).not.toHaveBeenCalled()
    expect(redo).not.toHaveBeenCalled()
  })

  it('keeps one group for adjacent input and separates edit categories', () => {
    const resource: CodeMirrorHistoryResource = {
      history: { canUndo: false, canRedo: false },
      undo: vi.fn(),
      redo: vi.fn()
    }
    const adapter = createCodeMirrorHistoryAdapter(() => resource)
    const first = adapter.historyGroup(viewUpdateFor('input.type'))
    const second = adapter.historyGroup(viewUpdateFor('input.type'))
    const deletion = adapter.historyGroup(viewUpdateFor('delete.backward'))

    expect(first).toBeDefined()
    expect(second).toBe(first)
    expect(deletion).toBeDefined()
    expect(deletion).not.toBe(first)

    adapter.reset()
    expect(adapter.historyGroup(viewUpdateFor('input.type'))).not.toBe(first)
    adapter.dispose()
  })
})
