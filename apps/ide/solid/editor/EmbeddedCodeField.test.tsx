import { fireEvent, render } from '@solidjs/testing-library'
import { ViewShown } from '@salplabs/ui'
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { rangeGeometry } from '../../test/rangeGeometry'
import { EmbeddedCodeField } from './EmbeddedCodeField'

const geometry = rangeGeometry()
beforeEach(geometry.install)
afterEach(geometry.restore)

it('is left when its view hides, so that its editor asks for nothing any more', async () => {
  const [isShown, show] = createSignal(true)
  const view = render(() => (
    <ViewShown value={isShown}>
      <EmbeddedCodeField
        value="query.is_baby"
        label="Condition"
        identity="condition"
        language="molang"
        onCommit={() => {}}
      />
    </ViewShown>
  ))
  fireEvent.focus(view.getByRole('textbox', { name: 'Condition' }))
  flush()
  await vi.waitFor(() => expect(view.container.querySelector('.salp-code')).toBeTruthy())
  show(false)
  flush()
  expect(view.container.querySelector('.salp-code')).toBeNull()
  expect(view.getByRole('textbox', { name: 'Condition' }).textContent).toBe('query.is_baby')
})
