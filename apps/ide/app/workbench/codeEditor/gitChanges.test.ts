// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeEditors, openEditor } from '../../../test/codeEditor'
import { gitChanges } from './gitChanges'
import type { GitFileState } from './gitChangesKey'

afterEach(closeEditors)

const settle = () => new Promise(resolve => setTimeout(resolve))

function openTracked(text: string, initial: GitFileState, isDirty = false) {
  const listeners = new Set<() => void>()
  let state = initial
  let dirty = isDirty
  const source = {
    state: () => state,
    original: vi.fn(async (): Promise<string | null> => 'one\ntwo\n'),
    saved: vi.fn(async (): Promise<string | null> => 'one\ntwo\n'),
    refresh: vi.fn(),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    }
  }
  const features = [gitChanges({ source, path: 'a.txt', dirty: () => dirty })]
  const shown = openEditor({ modelValue: text, features })
  const actions = () =>
    new Map(
      shown.host
        .contextMenuActions()
        .find(({ id }) => id === 'editor-git')
        ?.actions.map(action => [action.id, action])
    )
  return {
    ...shown,
    shown,
    source,
    listeners,
    actions,
    setState: async (next: GitFileState, isDirty = dirty) => {
      state = next
      dirty = isDirty
      for (const listener of listeners) listener()
      await settle()
    }
  }
}

it('does not ask git about a clean file', async () => {
  const { source, actions, insert } = openTracked('one\ntwo\n', 'clean')
  await settle()
  expect(source.original).not.toHaveBeenCalled()
  expect(source.saved).not.toHaveBeenCalled()
  expect(actions().size).toBe(0)
  insert(0, 'x')
  expect(actions().size).toBe(4)
})

it('compares a clean file that has edits with the one on disk', async () => {
  const { source, actions } = openTracked('one\nTWO\n', 'clean', true)
  await settle()
  expect(source.saved).toHaveBeenCalledOnce()
  expect(source.original).not.toHaveBeenCalled()
  expect(actions().size).toBe(4)
})

it('goes through the changes and takes one back', async () => {
  const { shown, actions } = openTracked('one\nTWO\n', 'changed')
  await settle()
  expect(actions().get('editor.revertChange')?.disabled).toBe(true)
  shown.press('F5', { altKey: true })
  expect(shown.selection()).toEqual([4])
  actions().get('editor.revertChange')!.run()
  expect(shown.text()).toBe('one\ntwo\n')
  expect(actions().size).toBe(0)
})

it('reads the text again only when git has another state for the file', async () => {
  const { source, setState, actions } = openTracked('one\nTWO\n', 'unknown')
  await settle()
  expect(source.original).not.toHaveBeenCalled()
  await setState('first')
  await setState('first')
  expect(source.original).toHaveBeenCalledOnce()
  await setState('second')
  expect(source.original).toHaveBeenCalledTimes(2)
  expect(actions().size).toBe(4)
  await setState(null)
  expect(actions().size).toBe(0)
})

it('ignores an answer that is late', async () => {
  const { source, setState, actions } = openTracked('one\nTWO\n', 'unknown')
  const answers: ((text: string) => void)[] = []
  source.original.mockImplementation(() => new Promise(resolve => answers.push(resolve)))
  await setState('first')
  await setState('second')
  answers[1]!('one\nTWO\n')
  await settle()
  answers[0]!('nothing alike')
  await settle()
  expect(actions().size).toBe(0)
})

it('takes a clean file that was loaded again for clean until git has looked', async () => {
  const { shown, source, actions } = openTracked('one\n', 'clean')
  shown.update({ modelValue: 'one\nmore\n' })
  await settle()
  expect(actions().size).toBe(0)
  expect(source.refresh).toHaveBeenCalledOnce()
})

describe('when it stops', () => {
  it('no longer follows git', async () => {
    const { shown, listeners } = openTracked('one\n', 'changed')
    shown.update({ features: [] })
    expect(listeners.size).toBe(0)
    await settle()
    expect(shown.host.contextMenuActions().some(({ id }) => id === 'editor-git')).toBe(false)
  })
})
