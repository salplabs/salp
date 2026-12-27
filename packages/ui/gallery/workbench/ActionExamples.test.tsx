import { render } from '@solidjs/web'
import { fireEvent } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { UiProvider } from '@salpland/ui'
import { WorkbenchModelProvider } from './model'
import { ActionExamples } from './ActionExamples'

it('demonstrates independently controlled text and icon-only toggle buttons with stable labels', () => {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(
    () => (
      <UiProvider>
        <WorkbenchModelProvider>
          <ActionExamples />
        </WorkbenchModelProvider>
      </UiProvider>
    ),
    root
  )
  try {
    flush()
    const replace = screen.getByRole('button', { name: 'Replace', pressed: false })
    const matchCase = screen.getByRole('button', { name: 'Match case', pressed: true })
    fireEvent.click(replace)
    flush()
    expect(screen.getByRole('button', { name: 'Replace', pressed: true })).toBe(replace)
    expect(screen.getByRole('button', { name: 'Match case', pressed: true })).toBe(matchCase)
    fireEvent.click(matchCase)
    flush()
    expect(screen.getByRole('button', { name: 'Match case', pressed: false })).toBe(matchCase)
    expect(
      screen
        .getByRole('button', { name: 'Regular expression unavailable', pressed: false })
        .getAttribute('aria-disabled')
    ).toBe('true')
  } finally {
    dispose()
    root.remove()
  }
})
