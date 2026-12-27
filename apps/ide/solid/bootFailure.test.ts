// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

beforeEach(() => {
  vi.resetModules()
  document.body.innerHTML = '<div id="solid-root"><p>backdrop</p></div>'
})
afterEach(() => {
  document.body.innerHTML = ''
})

const fail = (error: Error) =>
  window.dispatchEvent(new ErrorEvent('error', { error, message: error.message, cancelable: true }))

it('shows a module that throws before the entry runs, with a reload button', async () => {
  const { entryStarted } = await import('./bootFailure')
  fail(new Error('workbench module threw'))
  entryStarted()
  const root = document.getElementById('solid-root')!
  expect(root.querySelector('p')?.textContent).toBe(
    'Unable to start the Solid workbench: workbench module threw'
  )
  expect(root.querySelector('button')?.textContent).toBe('Reload IDE')
})

it('leaves later errors to the running entry', async () => {
  const { entryStarted } = await import('./bootFailure')
  entryStarted()
  // The running app handles the synthetic event after boot.
  const onError = vi.fn((event: ErrorEvent) => event.preventDefault())
  window.addEventListener('error', onError, { once: true })
  fail(new Error('a feature failed later'))
  expect(onError).toHaveBeenCalledOnce()
  expect(document.getElementById('solid-root')?.textContent).toBe('backdrop')
})
