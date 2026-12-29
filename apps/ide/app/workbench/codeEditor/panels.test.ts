// @vitest-environment jsdom
import { Text } from '@salpland/pegea'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { closeEditors, openEditor } from '../../../test/codeEditor'
import { lineTarget } from './panels'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  closeEditors()
  vi.useRealTimers()
})

describe('where a line number leads', () => {
  const text = Text.of(Array.from({ length: 10 }, () => 'abcd').join('\n'))
  it.each([
    ['1', 0],
    ['3', 10],
    [' 3:2 ', 12],
    ['3:90', 14],
    [':2', 17],
    ['+2', 25],
    ['-2', 5],
    ['-90', 0],
    ['50%', 20],
    ['999', 45]
  ])('goes with %j to %i', (input, position) => {
    // The caret is in line 4.
    expect(lineTarget(text, input, 4)).toBe(position)
  })
  it.each(['', 'a', '+', '1.5', '3 4', '99999999999999999999'])('refuses %j', input => {
    expect(lineTarget(text, input, 4)).toBeNull()
  })
})

describe('searching', () => {
  it('says how many matches there are, and which one is selected', () => {
    const shown = openEditor({ modelValue: 'a b a' })
    const { panels } = shown.editor
    panels.openSearch()
    panels.setQuery({ text: 'a' })
    expect(shown.panels?.search).toMatchObject({ status: '2 matches', disabled: false })
    panels.withSearch(search => search.go(1))
    expect(shown.panels?.search?.status).toBe('1 of 2')
    panels.setQuery({ text: 'z' })
    expect(shown.panels?.search).toMatchObject({ status: 'No results', disabled: true })
    panels.setQuery({ text: '(', isRegex: true })
    expect(shown.panels?.search).toMatchObject({ status: 'Invalid expression', invalid: true })
  })

  it('follows edits', async () => {
    const shown = openEditor({ modelValue: 'a b a' })
    shown.editor.panels.openSearch()
    shown.editor.panels.setQuery({ text: 'a' })
    shown.insert(0, 'a')
    await vi.advanceTimersByTimeAsync(20)
    expect(shown.panels?.search?.status).toBe('3 matches')
  })

  it('never offers to replace in a read-only text', () => {
    const shown = openEditor({ modelValue: 'a', readonly: true })
    shown.editor.panels.openSearch(true)
    expect(shown.panels?.search).toMatchObject({ focus: 'search', readonly: true })
  })
})

describe('dialogs', () => {
  const prompt = { title: 'Name', description: '', submit: 'Go' }

  it('answers with null when another one takes its place or the editor closes', async () => {
    const { editor, host } = openEditor({ modelValue: 'a' })
    const first = editor.panels.prompt(prompt)
    const second = editor.panels.prompt(prompt)
    expect(await first).toBeNull()
    host.dispose()
    expect(await second).toBeNull()
  })

  it('moves along with the text that it belongs to', async () => {
    const shown = openEditor({ modelValue: 'ab' })
    void shown.editor.panels.prompt({ ...prompt, anchor: 1 })
    shown.insert(0, 'xyz')
    await vi.advanceTimersByTimeAsync(20)
    expect(shown.panels?.dialog?.anchor).toBe(4)
  })

  it('lets the user choose one of a list', async () => {
    const shown = openEditor({ modelValue: 'ab' })
    const { panels } = shown.editor
    const list = { title: '', icon: '', emptyMessage: '', items: [{ title: 'a' }, { title: 'b' }] }
    const chosen = panels.choose(list)
    const { dialog } = shown.panels!
    await panels.runItem(dialog?.kind === 'list' ? dialog.items[1]! : { title: '' })
    expect(await chosen).toBe(1)
    expect(shown.panels?.dialog).toBeNull()

    const cancelled = panels.choose(list)
    shown.press('Escape')
    expect(await cancelled).toBeNull()
  })

  it('leaves the caret where it was until the user confirms a line', async () => {
    const shown = openEditor({ modelValue: 'line\n'.repeat(100) })
    const { panels } = shown.editor
    const cancelled = panels.goToLine()
    panels.closeDialog()
    await cancelled
    expect(shown.selection()).toEqual([0])
    const going = panels.goToLine()
    panels.closeDialog('3:2')
    await going
    expect(shown.selection()).toEqual([12])
  })
})

it('lets hints go by themselves, but not problems', async () => {
  const shown = openEditor({ modelValue: '' })
  shown.editor.panels.showMessage('Hint')
  shown.editor.panels.showError(new Error('broken'), 'Could not format')
  expect(shown.panels?.messages.map(({ message }) => message)).toEqual([
    'Hint',
    'Could not format: broken'
  ])
  await vi.advanceTimersByTimeAsync(10_000)
  expect(shown.panels?.messages).toMatchObject([{ severity: 'error' }])
  shown.editor.panels.dismissMessage(shown.panels!.messages[0]!.id)
  expect(shown.panels?.messages).toEqual([])
})

it('limits replace to the opening selection until find closes', () => {
  const shown = openEditor({ modelValue: 'one one' })
  shown.select(0, 3)
  const { panels } = shown.editor
  panels.openSearch(true)
  panels.setQuery({ text: 'one', replacement: 'two', inSelection: true })
  panels.withSearch(s => s.replaceAll())
  expect(shown.text()).toBe('two one')
  panels.closeSearch()
  panels.openSearch()
  expect(shown.panels?.search?.query.inSelection).toBeFalsy()
})

describe('replacing all without the panel', () => {
  const text = 'one line\n'.repeat(20_000)
  const start = () => {
    // Every slice is over at once.
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 5))
    onTestFinished(() => void vi.restoreAllMocks())
    const shown = openEditor({ modelValue: text })
    const { panels } = shown.editor
    panels.openSearch(true)
    panels.setQuery({ text: 'one', replacement: 'two' })
    panels.closeSearch()
    panels.withSearch(search => search.replaceAll())
    return shown
  }

  it('goes on in the background for a large text', async () => {
    const shown = start()
    expect(shown.text()).toBe(text)
    await vi.advanceTimersByTimeAsync(1000)
    expect(shown.text()).toBe(text.replaceAll('one', 'two'))
  })

  it('stops with the editor', async () => {
    const shown = start()
    const { document } = shown.editor
    shown.editor.panels.dispose()
    await vi.advanceTimersByTimeAsync(1000)
    expect(document.text.toString()).toBe(text)
  })
})
