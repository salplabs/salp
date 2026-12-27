import { render, waitFor } from '@solidjs/testing-library'
import { expectNoReactiveWarnings } from '../../../test/reactiveWarnings'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { getOriginalDoc } from '@codemirror/merge'
import { TextDiff } from './TextDiff'

it('mounts a real read-only comparison and retires it when its source or owner changes', async () => {
  const [modified, setModified] = createSignal('new value')
  const [originalText, setOriginalText] = createSignal('old value')
  const [path, setPath] = createSignal('file.json')
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => (
    <TextDiff path={path()} original={originalText()} modified={modified()} />
  ))
  await waitFor(() =>
    expect(view.container.querySelector('.cm-content')?.textContent).toContain('new value')
  )
  const original = EditorView.findFromDOM(view.container.querySelector('.cm-content')!)!
  expect(original.state.facet(EditorState.readOnly)).toBe(true)
  expect(original.contentDOM.getAttribute('contenteditable')).toBe('false')
  setModified('updated value')
  flush()
  await waitFor(() =>
    expect(view.container.querySelector('.cm-content')?.textContent).toContain('updated value')
  )
  const next = EditorView.findFromDOM(view.container.querySelector('.cm-content')!)!
  expect(next).toBe(original)
  expect(view.queryByText('Preparing text comparison')).toBeNull()
  setOriginalText('changed baseline')
  flush()
  await waitFor(() => expect(getOriginalDoc(original.state).toString()).toBe('changed baseline'))
  expect(EditorView.findFromDOM(view.container.querySelector('.cm-content')!)).toBe(original)
  setPath('other.txt')
  flush()
  await waitFor(() => expect(original.dom.isConnected).toBe(false))
  view.unmount()
  expect(next.dom.isConnected).toBe(false)
  expectNoReactiveWarnings(capture)
  capture.stop()
})
