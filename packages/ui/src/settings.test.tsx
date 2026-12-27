import { fireEvent, render, screen } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { highlightParts, SettingGroup, SettingRow } from './settings'

it('marks every query term case-insensitively and ignores filter tokens', () => {
  expect(highlightParts('Word wrap', 'WRAP')).toEqual([
    { text: 'Word ', match: false },
    { text: 'wrap', match: true }
  ])
  expect(highlightParts('Tab size', 'tab si')).toEqual([
    { text: 'Tab', match: true },
    { text: ' ', match: false },
    { text: 'si', match: true },
    { text: 'ze', match: false }
  ])
  expect(highlightParts('Font size', '@modified')).toEqual([{ text: 'Font size', match: false }])
})

it('labels its control, describes the row and offers reset only when modified', () => {
  const reset = vi.fn()
  const view = render(() => (
    <SettingGroup title="Display">
      <SettingRow
        label="Line numbers"
        description="Show line numbers in the gutter."
        controlId="numbers"
        modified
        onReset={reset}
        query="line"
      >
        <input id="numbers" type="checkbox" />
      </SettingRow>
      <SettingRow label="Word wrap">
        <input type="checkbox" aria-label="Word wrap" />
      </SettingRow>
    </SettingGroup>
  ))
  try {
    flush()
    expect(screen.getByRole('region', { name: 'Display' })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: 'Line numbers' })).toBeTruthy()
    const row = screen.getByRole('group', { name: 'Line numbers' })
    expect(row.dataset.modified).toBe('')
    expect(document.getElementById(row.getAttribute('aria-describedby')!)?.textContent).toBe(
      'Show line numbers in the gutter.'
    )
    expect(row.querySelector('mark')?.textContent).toBe('Line')
    fireEvent.click(screen.getByRole('button', { name: 'Reset Line numbers to default' }))
    expect(reset).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Reset Word wrap to default' })).toBeNull()
  } finally {
    view.unmount()
  }
})
