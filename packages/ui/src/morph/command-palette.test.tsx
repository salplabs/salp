import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { advance, settle } from '../../test/morph'
import { MorphCommandPalette } from './command-palette'
import { Tooltip } from '../overlays/tooltip'
import type { CommandItem } from '../command-palette'

const { animate } = vi.hoisted(() => ({
  animate: vi.fn(() => ({ finished: Promise.resolve(), stop: vi.fn() }))
}))
vi.mock('motion/mini', () => ({ animate }))

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  Object.defineProperty(Element.prototype, 'animate', { value: vi.fn(), configurable: true })
  // The first observation reports the size, as browsers do before painting.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private report: () => void) {}
      observe() {
        this.report()
      }
      unobserve() {}
      disconnect() {}
    }
  )
  // jsdom has no layout; the pill only renders once its anchor has a measured width.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 100,
    y: 5,
    top: 5,
    left: 100,
    right: 400,
    bottom: 35,
    width: 300,
    height: 30,
    toJSON() {}
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete (Element.prototype as Partial<Element>).animate
})

function renderPill() {
  const changed = vi.fn(),
    selected = vi.fn(),
    afterClose = vi.fn()
  let setOpen!: (open: boolean) => unknown
  let setItems!: (items: readonly CommandItem[]) => unknown
  render(
    () => {
      const [open, changeOpen] = createSignal(false)
      const [query, setQuery] = createSignal('')
      const [items, changeItems] = createSignal<readonly CommandItem[]>([])
      setOpen = changeOpen
      setItems = changeItems
      return (
        <>
          <button>Editor</button>
          <Tooltip content="Attachable" ariaLabel="Hinted kind" />
          <MorphCommandPalette
            open={open()}
            onOpenChange={next => {
              changed(next)
              changeOpen(next)
            }}
            query={query()}
            onQueryChange={setQuery}
            items={items()}
            onSelect={selected}
            onAfterClose={afterClose}
            title="Quick Open"
            pillLabel="Search files and commands"
            pillPlaceholder="Search demo…"
            shortcuts={['⌘', 'P']}
          />
        </>
      )
    },
    { baseElement: document.body }
  )
  return {
    changed,
    selected,
    afterClose,
    setOpen: (open: boolean) => setOpen(open),
    setItems: (items: readonly CommandItem[]) => setItems(items)
  }
}

it('opens from its own field and keeps that input as the expanded combobox', async () => {
  const pill = renderPill()
  await advance(300)
  expect(pill.afterClose).not.toHaveBeenCalled()
  const input = screen.getByRole('combobox', {
    name: 'Search files and commands'
  }) as HTMLInputElement
  expect(input.getAttribute('aria-expanded')).toBe('false')
  expect(input.placeholder).toBe('Search demo…')
  input.focus()
  await settle()
  expect(pill.changed).toHaveBeenCalledExactlyOnceWith(true)
  pill.setItems([{ id: 'one', label: 'manifest.json' }])
  await settle()
  // The same node becomes the dialog's combobox; focus and identity never move.
  expect(screen.getByRole('combobox', { name: 'Quick Open' })).toBe(input)
  expect(document.activeElement).toBe(input)
  expect(input.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByRole('dialog', { name: 'Quick Open' }).contains(input)).toBe(true)
  fireEvent.keyDown(input, { key: 'Enter' })
  await settle()
  expect(pill.selected).toHaveBeenCalledWith('one')
  expect(pill.changed).toHaveBeenLastCalledWith(false)
})

it('closes a hovered hint when it opens over its trigger', async () => {
  const pill = renderPill()
  await advance(300)
  const trigger = screen.getByRole('button', { name: 'Hinted kind' })
  fireEvent.pointerEnter(trigger, { pointerType: 'mouse' })
  fireEvent.pointerMove(trigger, { pointerType: 'mouse' })
  await advance(500)
  expect(screen.getByRole('tooltip').textContent).toBe('Attachable')
  // Opened from the keyboard, the pointer still resting on the trigger.
  pill.setOpen(true)
  await advance(400)
  expect(screen.queryByRole('tooltip')).toBeNull()
})

it('restores the previous focus owner, keeps results while folding and releases follow-up work', async () => {
  const pill = renderPill()
  await advance(300)
  const editor = screen.getByRole('button', { name: 'Editor' })
  editor.focus()
  pill.setOpen(true)
  pill.setItems([{ id: 'one', label: 'manifest.json' }])
  await advance(400)
  const input = screen.getByRole('combobox', { name: 'Quick Open' })
  expect(document.activeElement).toBe(input)
  fireEvent.keyDown(input, { key: 'Escape' })
  // Hosts drop their results as soon as the palette closes.
  pill.setItems([])
  await settle()
  expect(pill.changed).toHaveBeenLastCalledWith(false)
  expect(document.activeElement).toBe(editor)
  expect(screen.queryByRole('dialog')).toBeNull()
  // The folding panel keeps its last results until it is a pill again; it is inert while it folds.
  expect(screen.getByRole('option', { name: /manifest.json/, hidden: true })).toBeTruthy()
  expect(pill.afterClose).toHaveBeenCalledOnce()
  await advance(400)
  expect(screen.queryByRole('option', { hidden: true })).toBeNull()
  expect(
    screen
      .getByRole('combobox', { name: 'Search files and commands' })
      .getAttribute('aria-expanded')
  ).toBe('false')
})

it('prevents a disabled pill from taking focus or editing the host query', async () => {
  const change = vi.fn()
  render(() => (
    <MorphCommandPalette
      disabled
      open={false}
      onOpenChange={vi.fn()}
      query=""
      onQueryChange={change}
      items={[]}
      onSelect={vi.fn()}
      pillLabel="Search"
    />
  ))
  await advance(300)
  const input = screen.getByRole('combobox') as HTMLInputElement
  input.focus()
  fireEvent.input(input, { target: { value: 'file' } })
  await settle()
  expect(change).not.toHaveBeenCalled()
  expect(input.disabled).toBe(true)
  expect(document.activeElement).not.toBe(input)
})
