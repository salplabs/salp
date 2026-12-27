import { fireEvent, render, screen } from '@solidjs/testing-library'
import { settled as settle } from '../test/settled'
import { describe, expect, it, vi } from 'vite-plus/test'
import { ValueGroup, ValueRow } from './value-row'

describe('ValueRow', () => {
  it('marks a changed value for screen readers and resets it', async () => {
    const reset = vi.fn()
    render(() => (
      <ValueGroup title="Combat">
        <ValueRow
          label="Health"
          control={<input aria-label="Health" />}
          changed
          changedLabel="changed from 20"
          resetLabel="Reset Health to 20"
          onReset={reset}
          error="Health must be at most 1024."
        />
      </ValueGroup>
    ))
    await settle()
    expect(screen.getByRole('group', { name: 'Combat' })).toBeTruthy()
    expect(screen.getByText(', changed from 20')).toBeTruthy()
    expect(screen.getByText('Health must be at most 1024.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reset Health to 20' }))
    expect(reset).toHaveBeenCalled()
  })

  it('offers reset only while changed', async () => {
    render(() => (
      <ValueRow
        label="Health"
        control={<input aria-label="Health" />}
        onReset={() => {}}
        resetLabel="Reset Health"
      />
    ))
    await settle()
    expect(screen.queryByRole('button', { name: 'Reset Health' })).toBeNull()
  })

  it('names its group by the label and describes it like a setting row', async () => {
    render(() => (
      <ValueRow
        label="Health"
        description="Added to the copy"
        control={<input aria-label="Health" />}
        error="Health must be at most 1024."
      />
    ))
    await settle()
    const row = screen.getByRole('group', { name: 'Health' })
    expect(row.classList.contains('salp-setting-row')).toBe(true)
    const described = row
      .getAttribute('aria-describedby')!
      .split(' ')
      .map(id => document.getElementById(id)!.textContent)
    expect(described).toEqual(['Added to the copy', 'Health must be at most 1024.'])
  })

  it('shows overrides behind a disclosure', async () => {
    render(() => (
      <ValueRow
        label="Speed"
        control={<input aria-label="Speed everywhere" />}
        overridesLabel="Per scope · 2 scopes"
        overrides={
          <ValueRow density="nested" label="Baby" control={<input aria-label="Speed in Baby" />} />
        }
      />
    ))
    await settle()
    expect(screen.queryByLabelText('Speed in Baby')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Per scope/ }))
    await settle()
    expect(screen.getByLabelText('Speed in Baby')).toBeTruthy()
  })
})
