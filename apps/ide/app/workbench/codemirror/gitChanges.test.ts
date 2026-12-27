// @vitest-environment jsdom
import { Chunk } from '@codemirror/merge'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  closeGitChangePeek,
  gitBaseText,
  gitPeekField,
  gitChangeGutter,
  gitChunks,
  gitDiffField,
  gitLineChange,
  nextGitChange,
  previousGitChange,
  revertGitChange,
  setGitBase,
  toggleGitChangePeek
} from './gitChanges'
import { editorMenuContributions } from './editorMenuContributions'
import { mirroredEdit } from './editorAnnotations'
import type { GitChangesSource, GitFileState } from './gitChangesKey'

const base = ['one', 'two', 'three', 'four', 'five', 'six'].join('\n')

function stateWith(doc: string, original = base) {
  const state = EditorState.create({ doc, extensions: [gitDiffField] })
  return state.update({ effects: setGitBase.of(gitBaseText(original)) }).state
}

function changes(state: EditorState) {
  return Array.from({ length: state.doc.lines }, (_, index) => {
    const line = state.doc.line(index + 1)
    return gitLineChange(gitChunks(state), line.from, line.to)
  })
}

describe('git diff state', () => {
  it('marks added, modified and deleted lines', () => {
    const state = stateWith(['one', 'TWO', 'three', 'new', 'four', 'six'].join('\n'))
    expect(changes(state)).toEqual([null, 'modified', null, 'added', null, 'deleted'])
  })

  it('has no chunks when the base is the buffer itself', () => {
    const state = EditorState.create({ doc: base, extensions: [gitDiffField] })
    const next = state.update({ effects: setGitBase.of(state.doc) }).state
    expect(gitChunks(next)).toEqual([])
    const edited = next.update({ changes: { from: 0, to: 3, insert: 'ONE' } }).state
    expect(changes(edited)[0]).toBe('modified')
  })

  it('updates incrementally to the same chunks as a full rebuild', () => {
    let state = stateWith(base)
    const edits = [
      { from: 4, to: 7, insert: 'TWO' },
      { from: 0, insert: 'zero\n' },
      { from: base.length + 5, insert: '\nseven' }
    ]
    for (const change of edits) state = state.update({ changes: change }).state
    const full = Chunk.build(gitBaseText(base), state.doc)
    expect(gitChunks(state).map(({ fromB, toB, fromA, toA }) => [fromA, toA, fromB, toB])).toEqual(
      full.map(({ fromB, toB, fromA, toA }) => [fromA, toA, fromB, toB])
    )
  })

  it('accepts CRLF base text', () => {
    const state = stateWith(base, base.replace(/\n/g, '\r\n'))
    expect(gitChunks(state)).toEqual([])
  })

  it('clears markers when the base is removed', () => {
    const state = stateWith('changed')
    expect(gitChunks(state.update({ effects: setGitBase.of(null) }).state)).toEqual([])
  })
})

describe('git change commands', () => {
  let view: EditorView | undefined
  afterEach(() => view?.destroy())

  function mount(doc: string, cursor = 0) {
    view = new EditorView({ parent: document.body, state: stateWith(doc) })
    view.dispatch({ selection: { anchor: cursor } })
    return view
  }

  it('moves between changes and wraps around', () => {
    const doc = ['one', 'TWO', 'three', 'four', 'FIVE', 'six'].join('\n')
    const editor = mount(doc)
    const line = () => editor.state.doc.lineAt(editor.state.selection.main.head).number
    expect(nextGitChange(editor)).toBe(true)
    expect(line()).toBe(2)
    nextGitChange(editor)
    expect(line()).toBe(5)
    nextGitChange(editor)
    expect(line()).toBe(2)
    previousGitChange(editor)
    expect(line()).toBe(5)
  })

  it('reverts the change under the cursor', () => {
    const doc = ['one', 'TWO', 'extra', 'three', 'four', 'five', 'six'].join('\n')
    const editor = mount(doc, doc.indexOf('TWO'))
    expect(revertGitChange(editor)).toBe(true)
    expect(editor.state.doc.toString()).toBe(base)
    expect(gitChunks(editor.state)).toEqual([])
  })

  it('restores deleted lines at the end of the document', () => {
    const doc = ['one', 'two', 'three', 'four'].join('\n')
    const editor = mount(doc, doc.length)
    expect(revertGitChange(editor)).toBe(true)
    expect(editor.state.doc.toString()).toBe(base)
  })

  it('does nothing away from a change', () => {
    const editor = mount(['one', 'TWO', 'three', 'four', 'five', 'six'].join('\n'), 0)
    expect(revertGitChange(editor)).toBe(false)
  })
})

describe('gitChangeGutter', () => {
  let view: EditorView | undefined
  afterEach(() => view?.destroy())

  function source(initial: GitFileState, original: string | null = base) {
    const listeners = new Set<() => void>()
    let state = initial
    const fake = {
      state: vi.fn(() => state),
      original: vi.fn(async () => original),
      saved: vi.fn(async () => base),
      refresh: vi.fn(),
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    } satisfies GitChangesSource
    return {
      fake,
      set(next: GitFileState) {
        state = next
        for (const listener of listeners) listener()
      },
      listeners
    }
  }

  function mount(doc: string, git: GitChangesSource, dirty = false) {
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        extensions: [gitChangeGutter({ source: git, path: 'BP/a.json', dirty: () => dirty })]
      })
    })
    return view
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 0))

  it('uses the buffer as the base for a clean file without asking git', async () => {
    const git = source('clean')
    const editor = mount(base, git.fake)
    await settle()
    expect(git.fake.original).not.toHaveBeenCalled()
    expect(editor.state.field(gitDiffField).base).toBe(editor.state.doc)
    editor.dispatch({ changes: { from: 0, insert: 'zero\n' } })
    expect(changes(editor.state)[0]).toBe('added')
  })

  it('re-bases a clean file on a reload from outside, but not on typing', async () => {
    const git = source('clean')
    const editor = mount(base, git.fake)
    await settle()
    editor.dispatch({ changes: { from: 0, to: 3, insert: 'ONE' }, userEvent: 'input.type' })
    await settle()
    expect(changes(editor.state)[0]).toBe('modified')
    expect(git.fake.refresh).not.toHaveBeenCalled()
    editor.dispatch({ changes: { from: 0, to: 3, insert: 'uno' } })
    await settle()
    expect(gitChunks(editor.state)).toEqual([])
    expect(git.fake.original).not.toHaveBeenCalled()
    // The status behind "clean" predates the reload, so a fresh read confirms it.
    expect(git.fake.refresh).toHaveBeenCalledTimes(1)
    git.set(' M@head')
    await settle()
    expect(git.fake.original).toHaveBeenCalledTimes(1)
  })

  it('fetches the index text for a changed file and renders markers', async () => {
    const git = source(' M')
    const editor = mount(['one', 'TWO', 'three', 'four', 'five', 'six'].join('\n'), git.fake)
    await settle()
    expect(git.fake.original).toHaveBeenCalledWith('BP/a.json')
    expect(editor.dom.querySelectorAll('.cm-salp-git-modified')).toHaveLength(1)
  })

  it('keeps the base for edits mirrored from a split pane', async () => {
    const git = source('clean')
    const editor = mount(base, git.fake)
    await settle()
    editor.dispatch({
      changes: { from: 0, to: 3, insert: 'ONE' },
      annotations: mirroredEdit.of(true)
    })
    await settle()
    expect(changes(editor.state)[0]).toBe('modified')
    expect(git.fake.refresh).not.toHaveBeenCalled()
  })

  it('compares a clean file with unsaved edits against disk, not git', async () => {
    const git = source('clean', '')
    const editor = mount(['one', 'TWO', 'three', 'four', 'five', 'six'].join('\n'), git.fake, true)
    await settle()
    expect(git.fake.saved).toHaveBeenCalledWith('BP/a.json')
    expect(git.fake.original).not.toHaveBeenCalled()
    expect(changes(editor.state)).toEqual([null, 'modified', null, null, null, null])
  })

  it('refetches only when the file state changes and clears on untracked', async () => {
    const git = source(' M')
    const editor = mount('changed', git.fake)
    await settle()
    git.set(' M')
    await settle()
    expect(git.fake.original).toHaveBeenCalledTimes(1)
    git.set('MM')
    await settle()
    expect(git.fake.original).toHaveBeenCalledTimes(2)
    git.set(null)
    expect(gitChunks(editor.state)).toEqual([])
  })

  it('waits while status is unknown and unsubscribes on destroy', async () => {
    const git = source('unknown')
    const editor = mount(base, git.fake)
    await settle()
    expect(editor.state.field(gitDiffField).base).toBeNull()
    git.set('clean')
    expect(editor.state.field(gitDiffField).base).toBe(editor.state.doc)
    editor.destroy()
    view = undefined
    expect(git.listeners.size).toBe(0)
  })

  it('offers change commands in the context menu only when there are changes', async () => {
    const git = source(' M')
    const editor = mount(['one', 'TWO', 'three', 'four', 'five', 'six'].join('\n'), git.fake)
    const menu = () =>
      editor.state.facet(editorMenuContributions).map(contribute => contribute(editor))
    expect(menu()).toEqual([null])
    await settle()
    expect(menu()[0]?.actions.map(action => action.title)).toEqual([
      'Next Change',
      'Previous Change',
      'Show Change',
      'Revert Change'
    ])
  })

  function peekHeader(editor: EditorView) {
    const kind = editor.dom.querySelector('.cm-salp-git-peek-kind')?.textContent
    return `${kind} ${editor.dom.querySelector('.cm-salp-git-peek-position')?.textContent}`
  }

  /** The gutter finds the line by height; jsdom has no layout, so aim at its estimated block. */
  function clickMarker(editor: EditorView, line: number) {
    const block = editor.lineBlockAt(editor.state.doc.line(line).from)
    const marker = editor.dom.querySelector('.cm-gutter.cm-salp-git-gutter')!
    const clientY = editor.documentTop + block.top + block.height / 2
    marker.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientY })
    )
  }

  it('opens the change inline when its gutter marker is clicked, and closes on a second click', async () => {
    const git = source(' M')
    const editor = mount(['one', 'TWO wide', 'three', 'four', 'five', 'six'].join('\n'), git.fake)
    await settle()
    clickMarker(editor, 2)
    expect(editor.state.field(gitPeekField)).toBe(4)
    const removed = [...editor.dom.querySelectorAll('.cm-salp-git-peek-deleted')]
    expect(removed.map(line => line.textContent)).toEqual(['two'])
    expect(peekHeader(editor)).toBe('Modified 1 of 1')
    expect(editor.dom.querySelectorAll('.cm-salp-git-peek-inserted')).toHaveLength(1)
    expect(editor.dom.querySelector('.cm-salp-git-peek-insertedText')).not.toBeNull()
    clickMarker(editor, 2)
    expect(editor.state.field(gitPeekField)).toBeNull()
    expect(editor.dom.querySelector('.cm-salp-git-peek')).toBeNull()
  })

  it('shows removed lines and closes once the change is reverted', async () => {
    const git = source(' M')
    const editor = mount(['one', 'two', 'five', 'six'].join('\n'), git.fake)
    await settle()
    clickMarker(editor, 3)
    const removed = [...editor.dom.querySelectorAll('.cm-salp-git-peek-deleted')]
    expect(removed.map(line => line.textContent)).toEqual(['three', 'four'])
    expect(editor.dom.querySelectorAll('.cm-salp-git-peek-inserted')).toHaveLength(0)
    expect(editor.dom.querySelector('.cm-salp-git-peek-deletedText')).toBeNull()
    const revert = editor.dom.querySelector<HTMLButtonElement>('[aria-label="Revert this change"]')!
    revert.click()
    expect(editor.state.doc.toString()).toBe(base)
    expect(editor.state.field(gitPeekField)).toBeNull()
  })

  it('moves the open inline diff with next and previous change, and closes on Escape', async () => {
    const git = source(' M')
    const editor = mount(['one', 'TWO', 'three', 'four', 'FIVE', 'six'].join('\n'), git.fake)
    await settle()
    expect(toggleGitChangePeek(editor)).toBe(false)
    nextGitChange(editor)
    expect(toggleGitChangePeek(editor)).toBe(true)
    expect(peekHeader(editor)).toBe('Modified 1 of 2')
    editor.dom.querySelector<HTMLButtonElement>('[aria-label="Next change"]')!.click()
    expect(editor.state.field(gitPeekField)).toBe(editor.state.doc.line(5).from)
    expect(peekHeader(editor)).toBe('Modified 2 of 2')
    expect(closeGitChangePeek(editor)).toBe(true)
    expect(closeGitChangePeek(editor)).toBe(false)
  })

  it('steps from the open inline diff rather than the cursor', async () => {
    const git = source(' M')
    const editor = mount(['one', 'TWO', 'three', 'FOUR', 'five', 'SIX'].join('\n'), git.fake)
    await settle()
    clickMarker(editor, 4)
    expect(editor.state.selection.main.head).toBe(0)
    nextGitChange(editor)
    expect(editor.state.field(gitPeekField)).toBe(editor.state.doc.line(6).from)
    previousGitChange(editor)
    previousGitChange(editor)
    expect(editor.state.field(gitPeekField)).toBe(editor.state.doc.line(2).from)
  })

  it('keeps the inline diff on its change while typing inside it', async () => {
    const git = source(' M')
    const editor = mount(['one', 'TWO', 'three', 'four', 'five', 'six'].join('\n'), git.fake)
    await settle()
    clickMarker(editor, 2)
    editor.dispatch({ changes: { from: 0, insert: 'zero\n' } })
    // The inserted line is its own change; the open one moved down a line.
    expect(editor.state.field(gitPeekField)).toBe(editor.state.doc.line(3).from)
    editor.dispatch({ changes: { from: editor.state.doc.line(3).to, insert: '!' } })
    expect(editor.state.field(gitPeekField)).toBe(editor.state.doc.line(3).from)
  })

  it('ignores a stale fetch that resolves after a newer state', async () => {
    let resolveFirst: (text: string) => void = () => {}
    const git = source(' M')
    git.fake.original.mockImplementationOnce(
      () => new Promise<string | null>(resolve => (resolveFirst = resolve))
    )
    const editor = mount(base, git.fake)
    await settle()
    git.set('clean')
    resolveFirst('stale\ntext')
    await settle()
    expect(editor.state.field(gitDiffField).base).toBe(editor.state.doc)
  })
})
