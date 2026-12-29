import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { CommandPalette, type CommandItem } from './command-palette'
import { Dialog } from './overlays'
import * as live from './announce'

async function renderPalette(initialItems: readonly CommandItem[]) {
  const selected = vi.fn()
  const opened = vi.fn()
  let setQuery!: (query: string) => unknown
  let setItems!: (items: readonly CommandItem[]) => unknown
  const result = render(
    () => {
      const [query, changeQuery] = createSignal('')
      const [items, changeItems] = createSignal(initialItems)
      setQuery = changeQuery
      setItems = changeItems
      return (
        <CommandPalette
          open
          onOpenChange={opened}
          query={query()}
          onQueryChange={changeQuery}
          items={items()}
          onSelect={selected}
        />
      )
    },
    { baseElement: document.body }
  )
  await settled()
  const input = screen.getByRole('combobox') as HTMLInputElement
  const activeOption = () =>
    document.getElementById(input.getAttribute('aria-activedescendant') ?? '')
  return { ...result, ...screen, input, activeOption, selected, opened, setQuery, setItems }
}

describe('CommandPalette', async () => {
  it('starts with an enabled command and skips disabled options in both directions', async () => {
    const result = await renderPalette([
      { id: 'disabled-first', label: 'Unavailable first', disabled: true },
      { id: 'first', label: 'First command' },
      { id: 'disabled-middle', label: 'Unavailable middle', disabled: true },
      { id: 'last', label: 'Last command' }
    ])
    expect(result.activeOption()?.textContent).toContain('First command')
    fireEvent.keyDown(result.input, { key: 'ArrowDown' })
    await settled()
    expect(result.activeOption()?.textContent).toContain('Last command')
    fireEvent.keyDown(result.input, { key: 'ArrowDown' })
    await settled()
    expect(result.activeOption()?.textContent).toContain('First command')
    fireEvent.keyDown(result.input, { key: 'ArrowUp' })
    await settled()
    fireEvent.keyDown(result.input, { key: 'Enter' })
    await settled()
    expect(result.selected).toHaveBeenCalledExactlyOnceWith('last')
    expect(result.opened).toHaveBeenLastCalledWith(false)
  })

  it('pages to the last enabled command and stays there', async () => {
    const result = await renderPalette(
      Array.from({ length: 12 }, (_, index) => ({
        id: `${index}`,
        label: `Command ${index}`,
        disabled: index === 0 || index === 11
      }))
    )
    const page = async (key: string) => {
      fireEvent.keyDown(result.input, { key })
      await settled()
      return result.activeOption()?.textContent
    }
    await page('PageDown')
    expect(await page('PageDown')).toContain('Command 10')
    expect(await page('PageDown')).toContain('Command 10')
    await page('PageUp')
    expect(await page('PageUp')).toContain('Command 1')
  })

  it('announces the last count when results change before the announcement', async () => {
    const say = vi.spyOn(live, 'announce').mockImplementation(() => {})
    const result = await renderPalette([{ id: 'a', label: 'A' }])
    vi.useFakeTimers()
    try {
      result.setQuery('a')
      flush()
      vi.advanceTimersByTime(200)
      const more = (count: number) =>
        Array.from({ length: count }, (_, index) => ({ id: `${index}`, label: `A${index}` }))
      result.setItems(more(2))
      flush()
      vi.advanceTimersByTime(1000)
      expect(say.mock.calls).toEqual([['2 results']])
      result.setItems(more(3))
      flush()
      vi.advanceTimersByTime(1000)
      expect(say).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      say.mockRestore()
    }
  })

  it('leaves Home and End to the search text', async () => {
    const result = await renderPalette([
      { id: 'first', label: 'First command' },
      { id: 'last', label: 'Last command' }
    ])
    fireEvent.keyDown(result.input, { key: 'End' })
    await settled()
    expect(result.activeOption()?.textContent).toContain('First command')
  })

  it('keeps 1000 results keyboard-accessible with bounded option DOM and a real active descendant', async () => {
    const result = await renderPalette(
      Array.from({ length: 1000 }, (_, index) => ({
        id: `command-${index}`,
        label: `Command ${index}`
      }))
    )
    expect(result.getByText('1000 results')).toBeDefined()
    expect(result.getAllByRole('option').length).toBeLessThanOrEqual(14)
    fireEvent.keyDown(result.input, { key: 'ArrowUp' })
    await settled()
    expect(result.activeOption()?.textContent).toContain('Command 999')
    expect(result.activeOption()?.getAttribute('aria-posinset')).toBe('1000')
    expect(result.activeOption()?.getAttribute('aria-setsize')).toBe('1000')
    const list = result.getByRole('listbox')
    fireEvent.scroll(list, { target: { scrollTop: 0 } })
    await settled()
    expect(result.getAllByRole('option').length).toBeLessThanOrEqual(14)
    expect(result.activeOption()?.textContent).toContain('Command 999')
    expect(list.contains(result.activeOption())).toBe(true)
    fireEvent.keyDown(result.input, { key: 'Enter' })
    await settled()
    expect(result.selected).toHaveBeenCalledWith('command-999')
  })

  it('resets selection and scrolling when the host changes query or replaces results', async () => {
    const result = await renderPalette(
      Array.from({ length: 1000 }, (_, index) => ({ id: `${index}`, label: `Old ${index}` }))
    )
    fireEvent.keyDown(result.input, { key: 'ArrowUp' })
    await settled()
    expect(result.activeOption()?.textContent).toContain('Old 999')
    const list = result.getByRole('listbox')
    expect(list.scrollTop).toBeGreaterThan(0)
    result.setQuery('new')
    await settled()
    expect(result.input.value).toBe('new')
    expect(list.scrollTop).toBe(0)
    expect(result.activeOption()?.textContent).toContain('Old 0')
    result.setItems([
      { id: 'disabled', label: 'Unavailable', disabled: true },
      { id: 'new', label: 'New result' }
    ])
    await settled()
    expect(result.activeOption()?.textContent).toContain('New result')
    fireEvent.keyDown(result.input, { key: 'Enter' })
    await settled()
    expect(result.selected).toHaveBeenCalledExactlyOnceWith('new')
  })

  it('does not select disabled results or commit a command during text composition', async () => {
    const result = await renderPalette([{ id: 'disabled', label: 'Unavailable', disabled: true }])
    expect(result.input.hasAttribute('aria-activedescendant')).toBe(false)
    fireEvent.keyDown(result.input, { key: 'ArrowDown' })
    await settled()
    fireEvent.keyDown(result.input, { key: 'Enter' })
    await settled()
    fireEvent.click(result.getByRole('option'))
    expect(result.selected).not.toHaveBeenCalled()
    result.setItems([{ id: 'available', label: 'Available' }])
    await settled()
    fireEvent.keyDown(result.input, { key: 'Enter', isComposing: true })
    await settled()
    expect(result.selected).not.toHaveBeenCalled()
  })
})

it('releases the command focus scope before an action opens another dialog', async () => {
  let pending = false
  let replacementInput: HTMLInputElement | undefined
  render(() => {
    const [open, setOpen] = createSignal(true)
    const [replacement, setReplacement] = createSignal(false)
    return (
      <>
        <CommandPalette
          open={open()}
          onOpenChange={setOpen}
          query=""
          onQueryChange={() => {}}
          items={[{ id: 'settings', label: 'Settings' }]}
          onSelect={() => {
            pending = true
          }}
          onAfterClose={() => {
            if (pending) {
              pending = false
              setReplacement(true)
            }
          }}
        />
        <Dialog
          open={replacement()}
          onOpenChange={setReplacement}
          title="Settings"
          initialFocus={() => replacementInput}
        >
          <input ref={replacementInput} aria-label="Setting value" />
        </Dialog>
      </>
    )
  })
  flush()
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
  flush()
  await waitFor(() => {
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeDefined()
    expect(document.activeElement).toBe(replacementInput)
  })
})

it('keeps result-window reads owned across closed host updates and reopening', async () => {
  const capture = OBSERVE!.diagnostics.capture()
  const [open, setOpen] = createSignal(false)
  const [query, setQuery] = createSignal('')
  const [items, setItems] = createSignal<readonly CommandItem[]>([])
  const view = render(() => (
    <CommandPalette
      open={open()}
      onOpenChange={setOpen}
      query={query()}
      onQueryChange={setQuery}
      items={items()}
      onSelect={() => {}}
    />
  ))
  try {
    flush()
    setItems(
      Array.from({ length: 1000 }, (_, index) => ({ id: String(index), label: `File ${index}` }))
    )
    flush()
    setOpen(true)
    flush()
    await waitFor(() => expect(screen.getByRole('combobox')).toBeTruthy())
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowUp' })
    flush()
    setOpen(false)
    flush()
    await waitFor(() => expect(screen.queryByRole('combobox')).toBeNull())
    setItems([])
    setQuery('json')
    flush()
    setItems([{ id: 'json', label: 'Open Visual JSON' }])
    setOpen(true)
    flush()
    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'Open Visual JSON' })).toBeTruthy()
    )
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|NO_OWNER/.test(event.code)
      )
    ).toEqual([])
  } finally {
    view.unmount()
    capture.stop()
  }
})

it('shows an error once with or without results, and restores the normal footer when cleared', () => {
  const [items, setItems] = createSignal<CommandItem[]>([])
  const [error, setError] = createSignal<string | null>('Could not load features')
  render(() => (
    <CommandPalette
      open
      onOpenChange={() => {}}
      query=""
      onQueryChange={() => {}}
      items={items()}
      onSelect={() => {}}
      error={error()}
    />
  ))
  flush()
  expect(screen.getAllByText('Could not load features')).toHaveLength(1)
  expect(screen.getByRole('alert').textContent).toBe('Could not load features')
  setItems([{ id: 'cow', label: 'Cow', icon: 'boxes' }])
  flush()
  expect(screen.getAllByText('Could not load features')).toHaveLength(1)
  expect(screen.getByRole('option').querySelector('.salp-command-icon-tile')).toBeTruthy()
  setError(null)
  flush()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText('1 result')).toBeTruthy()
})

it('can keep the palette open while handling a selection', () => {
  const selected = vi.fn(),
    opened = vi.fn()
  render(() => (
    <CommandPalette
      open
      onOpenChange={opened}
      query=""
      onQueryChange={() => {}}
      items={[{ id: 'cow', label: 'Cow' }]}
      onSelect={selected}
      closeOnSelect={false}
    />
  ))
  flush()
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
  flush()
  expect(selected).toHaveBeenCalledExactlyOnceWith('cow')
  expect(opened).not.toHaveBeenCalled()
})

it('renders optional filter controls between search and results and removes their area when cleared', () => {
  const [visible, setVisible] = createSignal(true)
  render(() => (
    <CommandPalette
      open
      onOpenChange={() => {}}
      query=""
      onQueryChange={() => {}}
      items={[]}
      onSelect={() => {}}
      filters={visible() && <button>Filter items</button>}
    />
  ))
  flush()
  const filters = screen.getByRole('group', { name: 'Filters' })
  expect(filters.contains(screen.getByRole('button', { name: 'Filter items' }))).toBe(true)
  expect(
    screen.getByRole('combobox').compareDocumentPosition(filters) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  expect(
    filters.compareDocumentPosition(screen.getByRole('listbox')) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  setVisible(false)
  flush()
  expect(screen.queryByRole('group', { name: 'Filters' })).toBeNull()
})

it('creates only the rows near the viewport, and reuses them for the next search', async () => {
  let created = 0
  let looked = 0
  const list = (length: number) => ({
    length,
    at: (index: number) => {
      looked++
      return index < length ? { id: `${index}`, label: `File ${index}` } : undefined
    }
  })
  const [items, setItems] = createSignal(list(50_000))
  const view = render(() => (
    <CommandPalette
      open
      onOpenChange={() => {}}
      query=""
      onQueryChange={() => {}}
      items={items()}
      onSelect={() => {}}
      renderLabel={item => {
        created++
        return <span>{item().label}</span>
      }}
    />
  ))
  await settled()
  const mounted = screen.getAllByRole('option')
  expect(mounted.length).toBeLessThanOrEqual(14)
  expect(created).toBeLessThanOrEqual(14)
  expect(looked).toBeLessThan(100)
  created = 0
  setItems(list(40_000))
  await settled()
  expect(created).toBe(0)
  expect(screen.getAllByRole('option')).toEqual(mounted)
  view.unmount()
})

it('follows a moving pointer, but not rows that scroll under a resting one', async () => {
  const result = await renderPalette([
    { id: 'first', label: 'First command' },
    { id: 'last', label: 'Last command' }
  ])
  const last = result.getAllByRole('option')[1]!
  const point = (movementX: number) => {
    const event = new MouseEvent('pointermove', { bubbles: true })
    Object.defineProperties(event, { movementX: { value: movementX }, movementY: { value: 0 } })
    fireEvent(last, event)
  }
  point(0)
  await settled()
  expect(result.activeOption()?.textContent).toContain('First command')
  point(3)
  await settled()
  expect(result.activeOption()?.textContent).toContain('Last command')
  fireEvent.click(last)
  expect(result.selected).toHaveBeenCalledExactlyOnceWith('last')
})
