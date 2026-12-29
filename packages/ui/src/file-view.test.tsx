import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { FileView } from './file-view'

it('searches nested paths, keeps multiselect gestures separate from opening, and bounds mounted rows', async () => {
  const onOpen = vi.fn(),
    onSelectionChange = vi.fn()
  const entries = Array.from({ length: 1000 }, (_, index) => ({
    path: `resource_pack/entity/bee_${index}.json`,
    name: `bee_${index}.json`,
    kind: 'file' as const
  }))
  const view = render(() => (
    <FileView
      entries={entries}
      label="Vanilla files"
      onOpen={onOpen}
      onSelectionChange={onSelectionChange}
    />
  ))
  try {
    fireEvent.input(screen.getByRole('textbox', { name: 'Search files' }), {
      target: { value: 'bee' }
    })
    flush()
    expect(screen.getAllByRole('treeitem').length).toBeLessThan(40)
    const first = screen.getByText('bee_0.json').closest('[role=treeitem]')!
    const second = screen.getByText('bee_1.json').closest('[role=treeitem]')!
    const row = first.querySelector('[data-slot="row"]')!
    expect(row.hasAttribute('title')).toBe(false)
    expect(row.hasAttribute('tabindex')).toBe(false)
    fireEvent.pointerEnter(first, { pointerType: 'mouse' })
    const hint = await screen.findByRole('tooltip')
    expect(hint.textContent).toBe(entries[0]!.path)
    expect(first.getAttribute('aria-describedby')).toBe(hint.id)
    fireEvent.mouseDown(first)
    flush()
    fireEvent.mouseDown(second, { ctrlKey: true })
    fireEvent.click(second, { ctrlKey: true })
    flush()
    expect(onSelectionChange).toHaveBeenLastCalledWith([entries[0]!.path, entries[1]!.path])
    expect(onOpen).not.toHaveBeenCalled()
    fireEvent.click(second)
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ path: entries[1]!.path }))
  } finally {
    view.unmount()
  }
})

it('builds folders from paths, lists them first in numeric order and searches ignoring case', () => {
  const file = (path: string) => ({
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
    kind: 'file' as const
  })
  const entries = [
    file('b10.json'),
    file('b2.json'),
    file('RP/Models/entity/Pig.geo.json'),
    file('RP/Models/cow.geo.json'),
    { path: 'BP', name: 'BP', kind: 'directory' as const }
  ]
  const view = render(() => <FileView entries={entries} label="Files" />)
  // Rows keep their elements while the list changes, so the elements aren't in the order they show.
  const titles = () =>
    screen
      .getAllByRole('treeitem')
      .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
      .map(row => row.textContent)
  try {
    expect(titles()).toEqual(['BP', 'RP', 'b2.json', 'b10.json'])
    fireEvent.input(screen.getByRole('textbox', { name: 'Search files' }), {
      target: { value: 'models PIG' }
    })
    flush()
    expect(titles()).toEqual(['RP', 'Models', 'entity', 'Pig.geo.json'])
  } finally {
    view.unmount()
  }
})
