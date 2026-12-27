import { fireEvent, render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { LogExample } from './LogExample'

it('demonstrates the public log viewport with append and controlled follow actions', () => {
  const view = render(() => <LogExample />)
  const log = view.getByRole('log', { name: 'Example streaming log' })
  expect(log.textContent).toContain('Build ready.')
  fireEvent.click(view.getByRole('button', { name: 'Append event' }))
  flush()
  expect(log.textContent).toContain('Event 3: streamed output remains readable.')
  const follow = view.getByRole('button', { name: 'Follow' })
  expect(follow.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(follow)
  flush()
  expect(follow.getAttribute('aria-pressed')).toBe('false')
  view.unmount()
})
