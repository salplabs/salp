import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it } from 'vitest'
import { NativeEditorBoundary } from './NativeEditorBoundary'

it('contains a resource error while neighboring editors keep working and allows retry', async () => {
  let broken = true
  function Resource() {
    return (
      <p>
        {(() => {
          if (broken) throw new Error('Resource decode failed')
          return 'Resource is ready'
        })()}
      </p>
    )
  }
  const view = render(() => (
    <>
      <textarea aria-label="Neighboring document" />
      <NativeEditorBoundary>
        <Resource />
      </NativeEditorBoundary>
    </>
  ))
  flush()
  await screen.findByText('Resource decode failed')
  const neighbor = screen.getByRole('textbox', {
    name: 'Neighboring document'
  }) as HTMLTextAreaElement
  fireEvent.input(neighbor, { target: { value: 'Still editable' } })
  flush()
  expect(neighbor.value).toBe('Still editable')
  broken = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry editor' }))
  flush()
  expect(await screen.findByText('Resource is ready')).toBeTruthy()
  expect(neighbor.value).toBe('Still editable')
  view.unmount()
})
