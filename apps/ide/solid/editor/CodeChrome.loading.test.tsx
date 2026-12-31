import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { EditorDocument, EditorModel, EditorView } from '@salplabs/pegea'
import { createSignal, flush } from 'solid-js'
import { afterEach, expect, it, vi } from 'vitest'
import { CodeChrome } from './CodeChrome'
import { EditorPanels, type EditorPanelsSnapshot } from '../../app/workbench/codeEditor/panels'

/** The panels load once for the whole file, so the tests that wait for them come first. */
const load = vi.hoisted(() => {
  let finish = () => {}
  const gate = new Promise<void>(resolve => (finish = resolve))
  return { finish, gate, fails: false }
})
vi.mock('./CodeChromePanels', async original => {
  await load.gate
  const { CodeChromePanels } = await original<typeof import('./CodeChromePanels')>()
  return {
    CodeChromePanels(props: Parameters<typeof CodeChromePanels>[0]) {
      if (load.fails) throw new Error('offline')
      return CodeChromePanels(props)
    }
  }
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function setup() {
  const [snapshot, setSnapshot] = createSignal<EditorPanelsSnapshot | null>(null)
  const host = document.body.appendChild(document.createElement('div'))
  const view = new EditorView(host, new EditorModel(new EditorDocument('one two one')))
  const panels = new EditorPanels(view, setSnapshot)
  const rendered = render(() => <CodeChrome code={{ panels: snapshot(), error: null }} />)
  cleanups.push(() => {
    panels.dispose()
    view.dispose()
    host.remove()
  }, rendered.unmount)
  flush()
  view.focus()
  return { view, panels }
}

it('goes back to the text on Escape while the search still loads', () => {
  const { view, panels } = setup()
  panels.openSearch()
  flush()
  expect(view.hasFocus).toBe(false)
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  flush()
  expect(panels.isSearching).toBe(false)
  expect(view.hasFocus).toBe(true)
})

it('leaves the focus alone for a message, and where the user went before', () => {
  const { view, panels } = setup()
  panels.showMessage('Saved.', 'info')
  flush()
  expect(view.hasFocus).toBe(true)
  const input = document.body.appendChild(document.createElement('input'))
  cleanups.push(() => input.remove())
  input.focus()
  void panels.goToLine()
  flush()
  expect(document.activeElement).toBe(input)
})

it('takes the keys from the text as soon as a search opens, and gives them to its field', async () => {
  const { view, panels } = setup()
  panels.openSearch()
  flush()
  expect(screen.queryByRole('textbox', { name: 'Find in file' })).toBeNull()
  expect(view.hasFocus).toBe(false)
  load.finish()
  const field = await screen.findByRole('textbox', { name: 'Find in file' })
  await waitFor(() => expect(document.activeElement).toBe(field))
})

it('goes back to the text and says so when the search can not load', async () => {
  load.fails = true
  const { view, panels } = setup()
  panels.openSearch()
  flush()
  await waitFor(() => {
    flush()
    expect(view.hasFocus).toBe(true)
  })
  expect(panels.isSearching).toBe(false)
  expect(screen.getByRole('alert').textContent).toContain('Could not load')
})

it('closes every search that can not show, and tries again', async () => {
  load.fails = true
  const { view, panels } = setup()
  panels.openSearch()
  flush()
  await waitFor(() => expect(panels.isSearching).toBe(false))
  panels.openSearch()
  flush()
  await waitFor(() => expect(panels.isSearching).toBe(false))
  expect(view.hasFocus).toBe(true)

  load.fails = false
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  flush()
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  panels.openSearch()
  flush()
  expect(await screen.findByRole('textbox', { name: 'Find in file' })).toBeDefined()
})
