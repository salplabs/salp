import { render, waitFor } from '@solidjs/testing-library'
import { expectNoReactiveWarnings } from '../../../test/reactiveWarnings'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { expect, it } from 'vitest'
import { TextDiff } from './TextDiff'

it('mounts a real read-only comparison and retires it when its source or owner changes', async () => {
  const [modified, setModified] = createSignal('new value')
  const [originalText, setOriginalText] = createSignal('old value')
  const [path, setPath] = createSignal('file.json')
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => (
    <TextDiff path={path()} original={originalText()} modified={modified()} />
  ))
  const editor = () => view.container.querySelector('.salp-code')
  const lines = () => editor()?.textContent
  await waitFor(() => expect(lines()).toContain('new value'))
  const original = editor()!
  expect(original.querySelector('[contenteditable=true]')).toBeNull()
  setModified('updated value')
  flush()
  await waitFor(() => expect(lines()).toContain('updated value'))
  expect(editor()).toBe(original)
  expect(view.queryByText('Preparing text comparison')).toBeNull()
  setOriginalText('changed baseline')
  flush()
  await waitFor(() => expect(original.textContent).toContain('changed baseline'))
  expect(editor()).toBe(original)
  setPath('other.txt')
  flush()
  await waitFor(() => expect(original.isConnected).toBe(false))
  view.unmount()
  expect(view.container.querySelector('.salp-code')).toBeNull()
  expectNoReactiveWarnings(capture)
  capture.stop()
})
