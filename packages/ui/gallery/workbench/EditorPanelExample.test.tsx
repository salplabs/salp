import { fireEvent, render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { EditorPanelExample } from './EditorPanelExample'

it('retains panel content through close, reopen and compact activation using shared panel commands', () => {
  const view = render(() => <EditorPanelExample />)
  flush()
  const draft = view.getByRole('textbox', { name: 'Persistent panel draft' }) as HTMLInputElement
  fireEvent.input(draft, { target: { value: 'Retained in the gallery' } })
  fireEvent.click(view.getByRole('button', { name: 'Close Issues panel' }))
  flush()
  expect(view.queryByRole('region', { name: 'Issues' })).toBeNull()
  fireEvent.click(view.getByRole('button', { name: 'Show issues' }))
  flush()
  expect(view.getByRole('region', { name: 'Issues' })).toBeDefined()
  fireEvent.click(view.getByRole('switch', { name: 'Compact panel tabs' }))
  flush()
  fireEvent.click(view.getByRole('tab', { name: 'Settings' }))
  flush()
  expect(view.getByRole('textbox', { name: 'Persistent panel draft' })).toBe(draft)
  expect(draft.value).toBe('Retained in the gallery')
})
