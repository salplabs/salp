import { render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { Badge } from './primitives'

it('keeps zero counts visible and exposes the exact count behind visual overflow', () => {
  const [count, setCount] = createSignal(0)
  const view = render(() => <Badge shape="pill" label={count()} max={99} icon="bell" />)
  flush()
  const badge = view.getByText('0').parentElement
  const icon = badge!.querySelector('svg')
  setCount(124)
  flush()
  expect(view.getByRole('img', { name: '124' })).toBe(badge)
  expect(view.getByText('99+').getAttribute('aria-hidden')).toBe('true')
  expect(badge!.querySelector('svg')).toBe(icon)
  expect(icon?.getAttribute('aria-hidden')).toBe('true')
})

it('names meaningful dots and icon badges while keeping unlabelled dots decorative', () => {
  const view = render(() => (
    <>
      <Badge shape="dot" label="Unread activity" tone="primary" />
      <Badge shape="dot" tone="success" />
      <Badge icon="bell" aria-label="Notifications" />
    </>
  ))
  flush()
  expect(view.getByRole('img', { name: 'Unread activity' }).textContent).toBe('')
  expect(view.getByRole('img', { name: 'Notifications' }).querySelector('svg')).toBeTruthy()
  const dots = view.container.querySelectorAll('[data-shape="dot"]')
  expect(dots[1]!.getAttribute('aria-hidden')).toBe('true')
  expect(dots[1]!.getAttribute('role')).toBeNull()
})
