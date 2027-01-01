import { render, fireEvent } from '@solidjs/testing-library'
import { waitFor, screen } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { KeybindingSettings } from './KeybindingSettings'
import type { Keybindings } from '../keybindingSettings'
import type { KeybindDraft, SettingsAction } from '../keybindingSettings'
import type { ActionKeybind, KeybindStroke } from '~/shell/actions/actions'
import {
  keybindsConflict,
  recordKeybind,
  setKeybindOverride,
  hasKeybindOverride
} from '~/shell/actions/keybinds'

it('updates an open shortcut page when another surface changes a binding', async () => {
  const id = 'test.live-shortcut'
  const load = async () => ({
    title: 'Keybindings',
    actions: [{ id, label: 'Live command', shortcuts: hasKeybindOverride(id) ? [['F7']] : [] }]
  })
  const view = render(() => (
    <KeybindingSettings page="keybinds" keybinds={{ load } as unknown as Keybindings} />
  ))
  try {
    await screen.findByText('Live command')
    setKeybindOverride(id, [{ key: 'F7' }])
    await screen.findByRole('button', { name: 'Change F7 for Live command' })
  } finally {
    view.unmount()
    setKeybindOverride(id, null)
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
it('supersedes an unresolved feature read and never displays the stale result', async () => {
  const one = deferred<{
    title: string
    actions: { id: string; label: string; shortcuts: string[][] }[]
  }>()
  const two = deferred<{
    title: string
    actions: { id: string; label: string; shortcuts: string[][] }[]
  }>()
  const load = vi.fn((id: string) => (id === 'one' ? one.promise : two.promise))
  const keybinds = { load } as unknown as Keybindings
  let select!: (id: string) => unknown
  render(() => {
    const [id, setId] = createSignal('one')
    select = setId
    return <KeybindingSettings page={id()} keybinds={keybinds} />
  })
  flush()
  expect(screen.getByRole('status').textContent).toContain('Loading')
  select('two')
  flush()
  two.resolve({
    title: 'Two',
    actions: [{ id: 'two-action', label: 'Current feature action', shortcuts: [['⌘', 'K']] }]
  })
  await screen.findByText('Current feature action')
  one.resolve({
    title: 'One',
    actions: [{ id: 'one-action', label: 'Stale feature action', shortcuts: [] }]
  })
  await Promise.resolve()
  flush()
  expect(screen.queryByText('Stale feature action')).toBeNull()
  expect(screen.getByText('Current feature action')).toBeTruthy()
})
it('reports a rejected read and retries through the graph', async () => {
  const load = vi
    .fn()
    .mockRejectedValueOnce(new Error('Catalog offline'))
    .mockResolvedValue({
      title: 'Flow',
      actions: [{ id: 'pan', label: 'Pan canvas', shortcuts: [] }]
    })
  render(() => (
    <KeybindingSettings page="flow-keybinds" keybinds={{ load } as unknown as Keybindings} />
  ))
  await screen.findByText('Could not load keybindings')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(screen.getByText('Pan canvas')).toBeTruthy())
})

/** A model whose drafts follow the runtime's rules on macOS, with one existing ⌘K owner. */
function recordingModel(
  actions: SettingsAction[] = [{ id: 'demo', label: 'Demo command', shortcuts: [] }]
) {
  const recorded = vi.fn()
  const draftKeybind = (event: KeyboardEvent, id?: string, first?: KeybindStroke): KeybindDraft => {
    const draft = recordKeybind(event, first, true)
    const taken =
      id !== 'palette' && draft.bind && keybindsConflict(draft.bind, { key: 'k', primary: true })
    return { ...draft, conflicts: draft.complete && taken ? ['Command palette'] : [] }
  }
  const capture = vi.fn((id: string, bind: ActionKeybind, index?: number) => {
    recorded(id, bind, index)
    return true
  })
  const resetKeybind = vi.fn()
  const removeKeybind = vi.fn()
  const load = vi.fn(async () => ({ title: 'Keybindings', actions }))
  return {
    recorded,
    resetKeybind,
    removeKeybind,
    keybinds: {
      load,
      draft: draftKeybind,
      capture,
      remove: removeKeybind,
      reset: resetKeybind
    } as unknown as Keybindings
  }
}

async function startRecording(name: string) {
  fireEvent.click(await screen.findByRole('button', { name }))
  flush()
}

it('previews held modifiers and saves the full chord only on Enter', async () => {
  const { recorded, keybinds } = recordingModel()
  const view = render(() => <KeybindingSettings page="keybindings" keybinds={keybinds} />)
  try {
    await startRecording('Add shortcut for Demo command')
    expect(screen.getByText('Press shortcut…')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Meta', metaKey: true })
    fireEvent.keyDown(window, { key: 'Shift', metaKey: true, shiftKey: true })
    flush()
    const button = screen.getByRole('button', { name: 'Add shortcut for Demo command' })
    expect(button.textContent).toContain('⌘')
    expect(button.textContent).toContain('⇧')
    expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
    fireEvent.keyUp(window, { key: 'Shift', metaKey: true })
    flush()
    expect(button.textContent).not.toContain('⇧')

    fireEvent.keyDown(window, { key: '#', metaKey: true })
    fireEvent.keyUp(window, { key: '#' })
    fireEvent.keyDown(window, { key: '#', metaKey: true, repeat: true })
    flush()
    expect(button.textContent).toContain('#')
    expect(screen.getByRole('status').textContent).toContain('Enter to save')
    expect(recorded).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'Enter' })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull())
    expect(recorded).toHaveBeenCalledExactlyOnceWith(
      'demo',
      { key: '#', primary: true, shift: undefined, alt: undefined },
      undefined
    )
  } finally {
    view.unmount()
  }
})

it('saves two strokes as a chord', async () => {
  const { recorded, keybinds } = recordingModel()
  const view = render(() => <KeybindingSettings page="keybindings" keybinds={keybinds} />)
  try {
    await startRecording('Add shortcut for Demo command')
    fireEvent.keyDown(window, { key: 'j', metaKey: true })
    fireEvent.keyUp(window, { key: 'j' })
    fireEvent.keyDown(window, { key: 'Shift', shiftKey: true })
    flush()
    const button = screen.getByRole('button', { name: 'Add shortcut for Demo command' })
    expect(button.textContent).toContain('⌘+J ⇧')
    fireEvent.keyUp(window, { key: 'Shift' })
    fireEvent.keyDown(window, { key: 's' })
    flush()
    expect(button.textContent).toContain('⌘+J S')
    fireEvent.keyDown(window, { key: 'Enter' })
    await waitFor(() => expect(recorded).toHaveBeenCalledOnce())
    expect(recorded.mock.calls[0]![1]).toMatchObject({
      key: 'j',
      primary: true,
      second: { key: 's' }
    })
  } finally {
    view.unmount()
  }
})

it('finds chords by their first stroke, then by both', async () => {
  const { keybinds } = recordingModel([
    { id: 'save', label: 'Save raw', shortcuts: [['⌘', 'K', 'then', 'S']] },
    { id: 'fold', label: 'Fold everything', shortcuts: [['⌘', 'K', 'then', '⌘', '0']] },
    { id: 'delete', label: 'Delete line', shortcuts: [['⌘', '⇧', 'K']] }
  ])
  const view = render(() => <KeybindingSettings page="keybindings" keybinds={keybinds} />)
  try {
    await screen.findByText('Delete line')
    const toggle = screen.getByRole('button', { name: 'Search by pressing a shortcut' })
    fireEvent.click(toggle)
    flush()
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    flush()
    expect(screen.queryByText('Delete line')).toBeNull()
    expect(screen.getByText('Save raw')).toBeTruthy()
    expect(screen.getByText('Fold everything')).toBeTruthy()
    fireEvent.keyDown(window, { key: 's' })
    flush()
    // The matched keys highlight letters in the labels, so look rows up by name.
    expect(screen.getByRole('group', { name: 'Save raw' })).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'Fold everything' })).toBeNull()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
  } finally {
    view.unmount()
  }
})

it('starts over on a third stroke and cancels on Escape', async () => {
  const { recorded, keybinds } = recordingModel()
  const view = render(() => <KeybindingSettings page="keybindings" keybinds={keybinds} />)
  try {
    await startRecording('Add shortcut for Demo command')
    fireEvent.keyDown(window, { key: 'j', metaKey: true })
    fireEvent.keyDown(window, { key: 'i', metaKey: true })
    fireEvent.keyDown(window, { key: 'u', metaKey: true })
    flush()
    const button = screen.getByRole('button', { name: 'Add shortcut for Demo command' })
    expect(button.textContent).toContain('U')
    expect(button.textContent).not.toContain('J')
    fireEvent.keyDown(window, { key: 'Escape' })
    flush()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(recorded).not.toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})

it('warns about commands that already use the chord before saving', async () => {
  const { recorded, keybinds } = recordingModel()
  const view = render(() => <KeybindingSettings page="keybindings" keybinds={keybinds} />)
  try {
    await startRecording('Add shortcut for Demo command')
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    flush()
    expect(screen.getByRole('status').textContent).toContain('Also used by Command palette')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(recorded).toHaveBeenCalledExactlyOnceWith(
        'demo',
        { key: 'k', primary: true, shift: undefined, alt: undefined },
        undefined
      )
    )
  } finally {
    view.unmount()
  }
})

it('finds commands by pressing their exact shortcut', async () => {
  const { keybinds } = recordingModel([
    { id: 'palette', label: 'Command palette', shortcuts: [['⌘', 'K']] },
    { id: 'delete', label: 'Delete line', shortcuts: [['⌘', '⇧', 'K']] }
  ])
  const view = render(() => <KeybindingSettings page="keybindings" keybinds={keybinds} />)
  try {
    await screen.findByText('Delete line')
    fireEvent.click(screen.getByRole('button', { name: 'Search by pressing a shortcut' }))
    flush()
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    flush()
    expect(screen.getByText('Command palette')).toBeTruthy()
    expect(screen.queryByText('Delete line')).toBeNull()
    fireEvent.input(screen.getByRole('textbox', { name: 'Search keybindings' }), {
      target: { value: 'delete' }
    })
    flush()
    expect(screen.getByRole('group', { name: 'Delete line' })).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'Command palette' })).toBeNull()
  } finally {
    view.unmount()
  }
})

it('offers Reset only for shortcuts the user changed', async () => {
  const { keybinds, resetKeybind } = recordingModel([
    { id: 'palette', label: 'Command palette', shortcuts: [['⌘', 'K']] },
    { id: 'delete', label: 'Delete line', shortcuts: [['⌘', 'J']], modified: true }
  ])
  const view = render(() => <KeybindingSettings page="keybindings" keybinds={keybinds} />)
  try {
    await screen.findByText('Delete line')
    expect(screen.queryByRole('button', { name: 'Reset Command palette to default' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reset Delete line to default' }))
    expect(resetKeybind).toHaveBeenCalledExactlyOnceWith('delete')
  } finally {
    view.unmount()
  }
})

it('adds another shortcut next to the existing ones', async () => {
  const { recorded, keybinds } = recordingModel([
    {
      id: 'comment',
      label: 'Toggle comment',
      shortcuts: [
        ['⌘', '/'],
        ['⌘', '#']
      ]
    }
  ])
  const view = render(() => <KeybindingSettings page="keybindings" keybinds={keybinds} />)
  try {
    await startRecording('Add shortcut for Toggle comment')
    expect(screen.getByRole('button', { name: 'Change ⌘ / for Toggle comment' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'j', metaKey: true })
    fireEvent.keyDown(window, { key: 'Enter' })
    await waitFor(() =>
      expect(recorded).toHaveBeenCalledExactlyOnceWith(
        'comment',
        { key: 'j', primary: true, shift: undefined, alt: undefined },
        undefined
      )
    )
  } finally {
    view.unmount()
  }
})

it('replaces the shortcut that was clicked', async () => {
  const { recorded, keybinds } = recordingModel([
    {
      id: 'comment',
      label: 'Toggle comment',
      shortcuts: [
        ['⌘', '/'],
        ['⌘', '#']
      ]
    }
  ])
  const view = render(() => <KeybindingSettings page="keybindings" keybinds={keybinds} />)
  try {
    await startRecording('Change ⌘ # for Toggle comment')
    fireEvent.keyDown(window, { key: 'j', metaKey: true })
    flush()
    expect(
      screen.getByRole('button', { name: 'Change ⌘ # for Toggle comment' }).textContent
    ).toContain('J')
    expect(
      screen.getByRole('button', { name: 'Change ⌘ / for Toggle comment' }).textContent
    ).toContain('/')
    fireEvent.keyDown(window, { key: 'Enter' })
    await waitFor(() =>
      expect(recorded).toHaveBeenCalledExactlyOnceWith(
        'comment',
        { key: 'j', primary: true, shift: undefined, alt: undefined },
        1
      )
    )
  } finally {
    view.unmount()
  }
})

it('removes a single shortcut', async () => {
  const { removeKeybind, keybinds } = recordingModel([
    {
      id: 'comment',
      label: 'Toggle comment',
      shortcuts: [
        ['⌘', '/'],
        ['⌘', '#']
      ]
    }
  ])
  const view = render(() => <KeybindingSettings page="keybindings" keybinds={keybinds} />)
  try {
    fireEvent.click(await screen.findByRole('button', { name: 'Remove ⌘ # from Toggle comment' }))
    expect(removeKeybind).toHaveBeenCalledExactlyOnceWith('comment', 1)
  } finally {
    view.unmount()
  }
})

it('hides the remove button of the shortcut being re-recorded and cancels on outside click', async () => {
  const { recorded, removeKeybind, keybinds } = recordingModel([
    {
      id: 'comment',
      label: 'Toggle comment',
      shortcuts: [
        ['⌘', '/'],
        ['⌘', '#']
      ]
    }
  ])
  const view = render(() => <KeybindingSettings page="keybindings" keybinds={keybinds} />)
  try {
    await startRecording('Change ⌘ # for Toggle comment')
    expect(screen.queryByRole('button', { name: 'Remove ⌘ # from Toggle comment' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Remove ⌘ / from Toggle comment' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'j', metaKey: true })
    fireEvent.pointerDown(
      screen.getByRole('button', { name: 'Cancel recording for Toggle comment' })
    )
    flush()
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
    fireEvent.pointerDown(document.body)
    flush()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Remove ⌘ # from Toggle comment' })).toBeTruthy()
    expect(recorded).not.toHaveBeenCalled()
    expect(removeKeybind).not.toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})
