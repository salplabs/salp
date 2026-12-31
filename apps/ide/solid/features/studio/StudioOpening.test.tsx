import { createSignal, flush } from 'solid-js'
import { expect, it } from 'vitest'
import { render } from '@solidjs/testing-library'
import { StudioOpening } from './StudioOpening'

it('builds the studio under its loading state and stays open when it loads again', () => {
  const [ready, setReady] = createSignal(false)
  const result = render(() => (
    <StudioOpening label="Loading studio" ready={ready()}>
      <button type="button">Tool</button>
    </StudioOpening>
  ))
  const tool = result.getByRole('button', { name: 'Tool' })
  expect(result.getByRole('status', { name: 'Loading studio' })).toBeTruthy()
  setReady(true)
  flush()
  expect(result.queryByRole('status')).toBeNull()
  setReady(false)
  flush()
  expect(result.queryByRole('status')).toBeNull()
  expect(result.getByRole('button', { name: 'Tool' })).toBe(tool)
})
