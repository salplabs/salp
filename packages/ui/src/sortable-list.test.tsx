import { fireEvent, render, screen } from '@solidjs/testing-library'
import { createAgent } from '@ui-sdk/solid/agent'
import { createSignal } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { SortableItem, SortableList } from './sortable-list'

const names = () => screen.getAllByRole('option').map(option => option.textContent)

it('selects with the arrows and moves a picked-up item with Space and the arrows', async () => {
  const [order, setOrder] = createSignal(['a', 'b', 'c'])
  const [selected, setSelected] = createSignal<string | null>('a')
  const moved = vi.fn()
  render(() => (
    <SortableList
      ariaLabel="Letters"
      orientation="horizontal"
      value={order()}
      onValueChange={(value, move) => {
        moved(move)
        setOrder(value)
      }}
      selected={selected()}
      onSelectedChange={setSelected}
    >
      {key => <SortableItem value={key}>{key}</SortableItem>}
    </SortableList>
  ))
  await settled()
  const list = screen.getByRole('listbox', { name: 'Letters' })
  expect(list.getAttribute('aria-orientation')).toBe('horizontal')
  const a = screen.getByRole('option', { name: 'a' })
  expect(a.getAttribute('aria-selected')).toBe('true')
  expect(a.tabIndex).toBe(0)
  a.focus()
  fireEvent.keyDown(a, { key: 'ArrowRight' })
  await settled()
  expect(selected()).toBe('b')
  const b = screen.getByRole('option', { name: 'b' })
  expect(document.activeElement).toBe(b)

  fireEvent.keyDown(b, { key: ' ' })
  await settled()
  expect(b.hasAttribute('data-grabbed')).toBe(true)
  fireEvent.keyDown(b, { key: 'ArrowRight' })
  await settled()
  expect(names()).toEqual(['a', 'c', 'b'])
  expect(moved).not.toHaveBeenCalled()
  fireEvent.keyDown(b, { key: ' ' })
  await settled()
  expect(moved).toHaveBeenCalledWith({ key: 'b', from: 1, to: 2 })
  expect(order()).toEqual(['a', 'c', 'b'])
  expect(b.hasAttribute('data-grabbed')).toBe(false)
  expect(document.activeElement).toBe(b)

  fireEvent.keyDown(b, { key: 'Enter' })
  fireEvent.keyDown(b, { key: 'Home' })
  fireEvent.keyDown(b, { key: 'Escape' })
  await settled()
  expect(names()).toEqual(['a', 'c', 'b'])
  expect(moved).toHaveBeenCalledTimes(1)

  const entries = createAgent()
    .snapshot()
    .filter(entry => !entry.offPage && entry.component !== 'more')
  for (const entry of entries) expect(entry.label, `${entry.component} has no name`).toBeTruthy()
})

it('reports the move when the host keys items by position and keeps that order', async () => {
  const [selected, setSelected] = createSignal<string | null>('0')
  const moved = vi.fn()
  const slots = ['0', '1', '2', '3']
  render(() => (
    <SortableList
      ariaLabel="Frames"
      value={slots}
      onValueChange={(_, move) => moved(move)}
      selected={selected()}
      onSelectedChange={setSelected}
    >
      {key => <SortableItem value={key}>{key}</SortableItem>}
    </SortableList>
  ))
  await settled()
  const first = screen.getByRole('option', { name: '0' })
  first.focus()
  fireEvent.keyDown(first, { key: 'Enter' })
  fireEvent.keyDown(first, { key: 'ArrowDown' })
  fireEvent.keyDown(first, { key: 'ArrowDown' })
  await settled()
  fireEvent.keyDown(first, { key: 'Enter' })
  await settled()
  expect(moved).toHaveBeenCalledWith({ key: '0', from: 0, to: 2 })
  expect(names()).toEqual(['0', '1', '2', '3'])
  await settled()
  expect(document.activeElement).toBe(screen.getByRole('option', { name: '2' }))
})

it("keeps a locked list's items selectable but in place", async () => {
  const [selected, setSelected] = createSignal<string | null>('a')
  const moved = vi.fn()
  render(() => (
    <SortableList
      ariaLabel="Letters"
      locked
      value={['a', 'b']}
      onValueChange={moved}
      selected={selected()}
      onSelectedChange={setSelected}
    >
      {key => <SortableItem value={key}>{key}</SortableItem>}
    </SortableList>
  ))
  await settled()
  const a = screen.getByRole('option', { name: 'a' })
  a.focus()
  fireEvent.keyDown(a, { key: ' ' })
  fireEvent.keyDown(a, { key: 'ArrowDown' })
  await settled()
  expect(a.hasAttribute('data-grabbed')).toBe(false)
  expect(selected()).toBe('b')
  fireEvent.click(a)
  await settled()
  expect(selected()).toBe('a')
  expect(moved).not.toHaveBeenCalled()
})

async function moveFirstOptionToEnd() {
  await settled()
  const a = screen.getByRole('option', { name: 'a' })
  a.focus()
  fireEvent.keyDown(a, { key: ' ' })
  fireEvent.keyDown(a, { key: 'ArrowDown' })
  fireEvent.keyDown(a, { key: 'ArrowDown' })
  fireEvent.keyDown(a, { key: ' ' })
  await settled()
  await new Promise(resolve => setTimeout(resolve, 200))
  return a
}

it('announces a move the host applies at its new position, not as put back', async () => {
  const [order, setOrder] = createSignal(['a', 'b', 'c'])
  render(() => (
    <SortableList
      ariaLabel="Letters"
      value={order()}
      onValueChange={(_, move) => {
        const next = order().filter(key => key !== move.key)
        next.splice(move.to, 0, move.key)
        setOrder(next)
      }}
      selected="a"
      onSelectedChange={() => {}}
    >
      {key => <SortableItem value={key}>{key}</SortableItem>}
    </SortableList>
  ))
  await moveFirstOptionToEnd()
  expect(order()).toEqual(['b', 'c', 'a'])
  expect(document.body.textContent).toContain('Dropped a at position 3 of 3.')
  expect(document.body.textContent).not.toContain('back to')
})

it('keeps order and focus without announcing a drop when the host refuses a move', async () => {
  render(() => (
    <SortableList
      ariaLabel="Letters"
      value={['a', 'b', 'c']}
      onValueChange={() => false}
      selected="a"
      onSelectedChange={() => {}}
    >
      {key => <SortableItem value={key}>{key}</SortableItem>}
    </SortableList>
  ))
  const a = await moveFirstOptionToEnd()
  expect(names()).toEqual(['a', 'b', 'c'])
  expect(document.body.textContent).not.toContain('Dropped a at position 3')
  expect(document.activeElement).toBe(a)
})
