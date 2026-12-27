import { render, fireEvent } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { CollapsibleExample } from './CollapsibleExample'

it('demonstrates retained drafts, independently enabled sections and sibling review actions', () => {
  const view = render(() => <CollapsibleExample />)
  flush()
  const field = view.getByRole('textbox', { name: 'Behavior identifier' }) as HTMLInputElement
  field.focus()
  fireEvent.input(field, { target: { value: 'example:glow' } })
  flush()
  const trigger = view.getByRole('button', { name: 'Optional behavior' })
  fireEvent.click(trigger)
  flush()
  expect(document.activeElement).toBe(trigger)
  expect(view.queryByRole('textbox')).toBeNull()
  fireEvent.click(trigger)
  flush()
  expect(view.getByRole('textbox')).toBe(field)
  expect(field.value).toBe('example:glow')
  fireEvent.click(view.getByRole('switch', { name: 'Enable optional behavior' }))
  flush()
  expect(trigger.getAttribute('aria-disabled')).toBe('true')
  expect(view.queryByRole('textbox')).toBeNull()
  fireEvent.click(view.getByRole('switch', { name: 'Enable optional behavior' }))
  flush()
  expect(view.getByRole('textbox')).toBe(field)
  const review = view.getByRole('button', { name: 'Review' })
  const disclosure = view.getByRole('button', { name: 'Review changes' })
  expect(disclosure.contains(review)).toBe(false)
  fireEvent.click(review)
  flush()
  expect(view.getByRole('region', { name: 'Review changes' })).toBeDefined()
  view.unmount()
})
