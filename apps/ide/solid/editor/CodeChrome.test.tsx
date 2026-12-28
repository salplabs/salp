import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { EditorDocument, EditorModel, EditorView, Text } from '@salpland/code-editor'
import { createSignal, flush, onSettled, Show } from 'solid-js'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { CodeChrome, preloadCodeChromePanels } from './CodeChrome'
import { CodeContextMenu } from './CodeContextMenu'
import { EditorPanels, type EditorPanelsSnapshot } from '../../app/workbench/codeEditor/panels'

beforeAll(preloadCodeChromePanels)

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})
function setup() {
  let snapshot: EditorPanelsSnapshot | null = null
  const listeners = new Set<() => void>()
  const host = document.createElement('div')
  document.body.append(host)
  const view = new EditorView(host, new EditorModel(new EditorDocument('one two one')))
  const panels = new EditorPanels(view, next => {
    snapshot = next
    for (const listener of listeners) listener()
  })
  const rendered = render(() => (
    <CodeChrome
      services={{
        getNativePane: () => null,
        subscribeNativePane: () => () => {},
        getCodeState: () => ({ panels: snapshot, error: null }),
        subscribeCode: listener => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        }
      }}
    />
  ))
  cleanups.push(() => {
    panels.dispose()
    view.dispose()
    host.remove()
  }, rendered.unmount)
  flush()
  return { view, panels, listeners }
}
describe('panels of the code editor', () => {
  it('prepares code actions from the keyboard and releases menu focus before opening the next editor input', async () => {
    const run = vi.fn()
    function PromptInput() {
      let input: HTMLInputElement | undefined
      onSettled(() => {
        input?.focus()
      })
      return (
        <input
          ref={element => {
            input = element
          }}
          aria-label="Inline rename"
        />
      )
    }
    const rendered = render(() => {
      const [editing, setEditing] = createSignal(false)
      let editor: HTMLTextAreaElement | undefined
      return (
        <>
          <CodeContextMenu
            enabled
            returnFocus={() => editor}
            services={{
              codeMenu: () => [[{ id: 'rename', label: 'Rename symbol' }]],
              runCodeMenu: id => {
                run(id, document.activeElement)
                setEditing(true)
              }
            }}
          >
            <textarea
              ref={element => {
                editor = element
              }}
              aria-label="Code editor"
            />
          </CodeContextMenu>
          <Show when={editing()}>
            <PromptInput />
          </Show>
        </>
      )
    })
    flush()
    const editor = screen.getByRole('textbox', { name: 'Code editor' })
    editor.focus()
    fireEvent.keyDown(editor, { key: 'F10', shiftKey: true })
    fireEvent.keyUp(editor, { key: 'F10', shiftKey: true })
    // Browsers follow Shift+F10 with a native contextmenu event.
    fireEvent.contextMenu(editor)
    flush()
    const item = await screen.findByRole('menuitem', { name: 'Rename symbol' })
    fireEvent.keyDown(item, { key: 'ArrowDown' })
    fireEvent.keyDown(item, { key: 'Enter' })
    fireEvent.keyUp(item, { key: 'Enter' })
    flush()
    await waitFor(() => {
      flush()
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Inline rename' }))
    })
    expect(run).toHaveBeenCalledExactlyOnceWith('rename', editor)
    expect(screen.queryByRole('menu')).toBeNull()
    rendered.unmount()
  })

  it('renders find/replace against the text of the editor and restores editor focus on Escape', async () => {
    const { view, panels } = setup()
    panels.openSearch(true)
    flush()
    const find = screen.getByRole('textbox', { name: 'Find in file' })
    const replacement = screen.getByRole('textbox', { name: 'Replace with' })
    await waitFor(() => expect(document.activeElement).toBe(replacement))
    fireEvent.input(find, { target: { value: 'one' } })
    flush()
    fireEvent.input(replacement, { target: { value: 'three' } })
    flush()
    fireEvent.click(screen.getByRole('button', { name: 'Replace all' }))
    expect(view.model.text.toString()).toBe('three two three')
    fireEvent.keyDown(replacement, { key: 'Escape' })
    flush()
    expect(screen.queryByRole('textbox', { name: 'Find in file' })).toBeNull()
    expect(document.activeElement).toBe(view.content)
  })

  it('keeps the caret while typing in the find field instead of reselecting its text', async () => {
    const { panels } = setup()
    panels.openSearch()
    flush()
    const find = screen.getByRole('textbox', { name: 'Find in file' }) as HTMLInputElement
    await waitFor(() => expect(document.activeElement).toBe(find))
    const select = vi.spyOn(find, 'select')
    fireEvent.input(find, { target: { value: 'on' } })
    flush()
    find.setSelectionRange(2, 2)
    fireEvent.input(find, { target: { value: 'one' } })
    flush()
    find.setSelectionRange(3, 3)
    flush()
    expect(select).not.toHaveBeenCalled()
    expect(find.selectionStart).toBe(3)
    expect(find.selectionEnd).toBe(3)
  })

  it('opens code actions as a menu at the caret, grouped by kind with the preferred fix focused', async () => {
    const { panels } = setup()
    panels.showActions(
      [
        { title: 'Remove trailing comma', kind: 'quickfix', preferred: true, run: () => {} },
        { title: 'Extract constant', kind: 'refactor.extract', run: () => {} },
        { title: 'Sort keys', kind: 'source.sortKeys', disabled: 'Already sorted', run: () => {} }
      ],
      'Trailing comma'
    )
    flush()
    const menu = await screen.findByRole('menu', { name: 'Code actions' })
    expect(menu.textContent).toContain('Trailing comma')
    expect(
      [...menu.querySelectorAll('.salp-menu-group-label')].map(label => label.textContent)
    ).toEqual(['Quick Fix', 'Extract', 'Source Action'])
    expect(
      within(menu).getByRole('menuitem', { name: 'Sort keys' }).getAttribute('aria-disabled')
    ).toBe('true')
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute('aria-label')).toBe('Remove trailing comma')
    )
  })

  it('keeps an anchored rename prompt live across document edits', async () => {
    const { view, panels } = setup()
    const result = panels.prompt({
      title: 'Rename symbol',
      description: 'Choose a name.',
      submit: 'Rename',
      field: { name: 'name', value: 'two' },
      anchor: 4
    })
    flush()
    const input = await screen.findByRole('textbox', { name: 'Rename symbol' })
    fireEvent.input(input, { target: { value: 'newName' } })
    flush()
    view.model.edit({ changes: [{ from: 0, to: 0, insert: Text.of('before ') }] })
    flush()
    const mapped = screen.getByRole('textbox', { name: 'Rename symbol' })
    fireEvent.submit(mapped.closest('form')!)
    flush()
    expect(await result).toBe('newName')
  })

  it('keeps an anchored definition picker live across document edits', async () => {
    const { view, panels } = setup()
    const result = panels.choose({
      title: 'Go to definition',
      icon: 'file',
      emptyMessage: 'No definitions found.',
      items: [{ title: 'first.json' }, { title: 'second.json' }],
      anchor: 4
    })
    flush()
    await screen.findByText('first.json')
    view.model.edit({ changes: [{ from: 0, to: 0, insert: Text.of('before ') }] })
    flush()
    fireEvent.click(screen.getByText('second.json'))
    flush()
    expect(await result).toBe(1)
  })

  it('resolves the editor-owned prompt and drops subscription callbacks when the native chrome unmounts', async () => {
    const { view, panels, listeners } = setup()
    const result = panels.prompt({
      title: 'Rename symbol',
      description: 'Choose a name.',
      submit: 'Rename',
      field: { name: 'name', value: 'before' }
    })
    flush()
    const input = screen.getByRole('textbox', { name: 'Rename symbol' })
    await waitFor(() => expect(document.activeElement).toBe(input))
    fireEvent.input(input, { target: { value: 'after' } })
    flush()
    fireEvent.submit(input.closest('form')!)
    flush()
    expect(await result).toBe('after')
    expect(document.activeElement).toBe(view.content)
    panels.showMessage('Check the selected file.', 'warning')
    flush()
    expect(screen.getByText('Check the selected file.')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss message' }))
    flush()
    expect(screen.queryByText('Check the selected file.')).toBeNull()
    cleanups.pop()!()
    expect(listeners.size).toBe(0)
  })

  it('keeps the replace row collapsed until toggled or requested, like VS Code', async () => {
    const { panels } = setup()
    panels.openSearch()
    flush()
    expect(screen.queryByRole('textbox', { name: 'Replace with' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Show replace/ }))
    flush()
    expect(screen.getByRole('textbox', { name: 'Replace with' })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: /Hide replace/ }))
    flush()
    expect(screen.queryByRole('textbox', { name: 'Replace with' })).toBeNull()
  })

  it('shows go to line as a button-less quick input with live validation and a scroll preview', async () => {
    const { view, panels } = setup()
    void panels.goToLine()
    flush()
    const input = screen.getByRole('textbox', { name: 'Go to line' })
    expect(screen.queryByRole('button', { name: 'Go' })).toBeNull()
    fireEvent.input(input, { target: { value: 'nope' } })
    flush()
    expect((await screen.findByRole('alert')).textContent).toContain('valid line')
    fireEvent.input(input, { target: { value: '1:4' } })
    flush()
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.submit(input.closest('form')!)
    flush()
    await waitFor(() => expect(view.model.selection.ranges[0]!.head).toBe(4))
  })

  it('resets go to line when the prompt is replaced, instead of keeping the previous field value', async () => {
    const { panels } = setup()
    void panels.goToLine()
    flush()
    const first = screen.getByRole('textbox', { name: 'Go to line' }) as HTMLInputElement
    fireEvent.input(first, { target: { value: 'nope' } })
    flush()
    expect(first.value).toBe('nope')
    void panels.goToLine()
    flush()
    const second = screen.getByRole('textbox', { name: 'Go to line' }) as HTMLInputElement
    await waitFor(() => expect(second.value).toBe('1'))
  })

  it('ignores Enter in find when there are no matches, matching the disabled toolbar buttons', async () => {
    const { view, panels } = setup()
    panels.openSearch()
    flush()
    const find = screen.getByRole('textbox', { name: 'Find in file' }) as HTMLInputElement
    await waitFor(() => expect(document.activeElement).toBe(find))
    fireEvent.input(find, { target: { value: 'missing' } })
    flush()
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('No results'))
    const before = view.model.selection.ranges[0]!.head
    fireEvent.keyDown(find, { key: 'Enter' })
    flush()
    expect(view.model.selection.ranges[0]!.head).toBe(before)
  })

  it('runs a chosen code action after the menu closes and hands focus back to the editor', async () => {
    const { view, panels } = setup()
    const run = vi.fn(() => document.activeElement)
    panels.showActions([{ title: 'Extract constant', run }])
    flush()
    const menu = await screen.findByRole('menu', { name: 'Code actions' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Extract constant' }))
    flush()
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
    expect(run.mock.results[0]?.value).toBe(view.content)
    expect(screen.queryByRole('menu', { name: 'Code actions' })).toBeNull()
  })

  it('says when there is nothing to offer and closes on Escape', async () => {
    const { panels } = setup()
    panels.showActions([])
    flush()
    const menu = await screen.findByRole('menu', { name: 'Code actions' })
    expect(within(menu).getByRole('menuitem', { name: 'No code actions here' })).toBeTruthy()
    fireEvent.keyDown(menu, { key: 'Escape' })
    flush()
    await vi.waitFor(() => expect(screen.queryByRole('menu', { name: 'Code actions' })).toBeNull())
  })

  it('shows go-to-definition rows like Quick Open: file name, directory, location, and a file-type icon tile', async () => {
    const { panels } = setup()
    panels.showList({
      title: 'Go to definition',
      icon: 'file',
      emptyMessage: 'No definitions found.',
      closeOnSelect: true,
      anchor: 0,
      items: [
        {
          title: 'mob.json',
          detail: 'BP/entities',
          location: '12:5',
          filePath: 'BP/entities/mob.json',
          icon: 'file'
        }
      ]
    })
    flush()
    await waitFor(() => expect(screen.getByText('mob.json')).toBeDefined())
    expect(screen.getByText('BP/entities')).toBeDefined()
    expect(screen.getByText('12:5')).toBeDefined()
    expect(document.querySelector('.salp-command-icon-tile')).toBeTruthy()
  })
})
