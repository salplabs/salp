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
  showError('code', 'Could not format', new Error('No server'))
  showMessage('code', 'No definition found')
  expect(shown()).toEqual([
    { title: 'This name is taken', description: undefined, color: 'info' },
    { title: 'No definition found', description: undefined, color: 'info' }
  ])
})
