import { fireEvent, render, screen } from '@solidjs/testing-library'
import { expect, it, vi } from 'vite-plus/test'
import { ShortcutAddButton, ShortcutChip } from './shortcut-chip'

it('keeps the remove button inside its chip and hides it while recording', () => {
  const edit = vi.fn()
  const remove = vi.fn()
  const view = render(() => (
    <>
      <ShortcutChip
        keys={['⌘', 'S']}
        label="Change ⌘ S"
        removeLabel="Remove ⌘ S"
        onEdit={edit}
        onRemove={remove}
      />
      <ShortcutChip
        keys={['⌘', 'K']}
        label="Change ⌘ K"
        removeLabel="Remove ⌘ K"
        capture={{ keys: ['⌘'], complete: false }}
        onEdit={edit}
        onRemove={remove}
      />
    </>
  ))
  try {
    const removeS = screen.getByRole('button', { name: 'Remove ⌘ S' })
    expect(removeS.closest('.salp-shortcut-chip')).toBe(
      screen.getByRole('button', { name: 'Change ⌘ S' }).closest('.salp-shortcut-chip')
    )
    fireEvent.click(removeS)
    expect(remove).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Remove ⌘ K' })).toBeNull()
    const recording = screen.getByRole('button', { name: 'Change ⌘ K' })
    expect(recording.getAttribute('aria-pressed')).toBe('true')
    expect(recording.textContent).toContain('…')
  } finally {
    view.unmount()
  }
})

it('shows the add text only when asked and the capture prompt while recording', () => {
  const view = render(() => (
    <>
      <ShortcutAddButton label="Add shortcut for Save" text="Add shortcut" onClick={() => {}} />
      <ShortcutAddButton
        label="Add shortcut for Open"
        capture={{ keys: [], complete: false }}
        onClick={() => {}}
      />
    </>
  ))
  try {
    expect(screen.getByRole('button', { name: 'Add shortcut for Save' }).textContent).toBe(
      'Add shortcut'
    )
    expect(screen.getByRole('button', { name: 'Add shortcut for Open' }).textContent).toContain(
      'Press shortcut…'
    )
  } finally {
    view.unmount()
  }
})
