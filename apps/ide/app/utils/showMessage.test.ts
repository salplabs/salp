import { afterEach, expect, it } from 'vitest'
import { useToast } from '~/composables/useToast'
import { showError, showMessage } from './showMessage'

const shown = () =>
  useToast()
    .snapshot()
    .map(({ title, description, color }) => ({ title, description, color }))

afterEach(() => useToast().clear())

it('replaces what the same kind of editor said before, and nothing else', () => {
  showMessage('flow', 'This name is taken')
  showMessage('code', 'No references found')
  showMessage('code', 'No definition found')
  expect(shown()).toEqual([
    { title: 'This name is taken', description: undefined, color: 'info' },
    { title: 'No definition found', description: undefined, color: 'info' }
  ])
})

it('keeps an error until somebody closes it, also when the editor says something else', () => {
  showError('code', 'Could not format', new Error('No server'))
  showMessage('code', 'No definition found')
  const [error, hint] = useToast().snapshot()
  expect(error).toMatchObject({ title: 'Could not format', description: 'No server', duration: 0 })
  expect(hint!.duration).toBeUndefined()
})
