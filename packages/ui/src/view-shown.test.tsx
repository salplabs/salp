import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import type { JSX } from '@solidjs/web'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { Combobox, Select } from './controls'
import { Dialog, Menu, Popover } from './overlays'
import { collectWhileHidden, heldWhileHidden, ViewShown, whileShown } from './view-shown'
import { VirtualTree } from './virtual-tree'

it('keeps the rows of a hidden list as they are and shows the latest ones with it', () => {
  const [shown, setShown] = createSignal(true)
  const [names, setNames] = createSignal(['one'])
  const itemKey = vi.fn((name: string) => name)
  render(() => (
    <ViewShown value={shown}>
      <VirtualTree
        items={names()}
        itemKey={itemKey}
        label="Files"
        renderRow={row => <span>{row.item}</span>}
      />
    </ViewShown>
  ))
  flush()
  const tree = screen.getByRole('tree')
  expect(tree.textContent).toBe('one')
  setShown(false)
  flush()
  itemKey.mockClear()
  setNames(['one', 'two'])
  flush()
  setNames(['one', 'two', 'three'])
  flush()
  expect(tree.textContent).toBe('one')
  expect(itemKey).not.toHaveBeenCalled()
  setShown(true)
  flush()
  expect(tree.textContent).toBe('onetwothree')
})

it('follows a value everywhere else', () => {
  const [value, setValue] = createSignal('a')
  render(() => {
    const text = whileShown(value)
    return <p>{text()}</p>
  })
  flush()
  setValue('b')
  flush()
  expect(screen.getByRole('paragraph').textContent).toBe('b')
})

/** Renders a view, and returns what shows and hides it. */
function viewWith(content: () => JSX.Element) {
  const [shown, show] = createSignal(true)
  render(() => <ViewShown value={shown}>{content()}</ViewShown>)
  flush()
  return (next: boolean) => {
    show(next)
    flush()
  }
}

it('holds a shared value still for everything in a hidden view', () => {
  const [value, setValue] = createSignal('a')
  const read = vi.fn(value)
  const shared = heldWhileHidden(read)
  let run = () => ''
  const show = viewWith(() => {
    run = shared
    return <p>{shared()}</p>
  })
  const outside = render(() => <b>{shared()}</b>)
  flush()
  const text = screen.getByRole('paragraph')
  show(false)
  read.mockClear()
  for (const next of ['b', 'c']) {
    setValue(next)
    flush()
  }
  expect(text.textContent).toBe('a')
  // What is outside of the view follows, and a command in it gets the current value.
  expect(outside.container.textContent).toBe('c')
  expect(run()).toBe('c')
  show(true)
  expect(text.textContent).toBe('c')
  setValue('d')
  flush()
  expect(text.textContent).toBe('d')
})

it('stops following a shared value once its view is gone', () => {
  const [value, setValue] = createSignal('a')
  const read = vi.fn(value)
  const shared = heldWhileHidden(read)
  const [shown, show] = createSignal(true)
  const view = render(() => (
    <ViewShown value={shown}>
      <p>{shared()}</p>
    </ViewShown>
  ))
  flush()
  show(false)
  flush()
  view.unmount()
  flush()
  read.mockClear()
  setValue('b')
  show(true)
  flush()
  expect(read).not.toHaveBeenCalled()
})

it('tells a hidden listener the last change of each key when its view shows again', () => {
  const run = vi.fn()
  let listener = (_change: { path: string; revision: number }) => {}
  const show = viewWith(() => {
    listener = collectWhileHidden(run, change => change.path)
    return null
  })
  listener({ path: 'a', revision: 1 })
  expect(run).toHaveBeenCalledOnce()
  show(false)
  run.mockClear()
  listener({ path: 'a', revision: 2 })
  listener({ path: 'b', revision: 3 })
  listener({ path: 'a', revision: 4 })
  expect(run).not.toHaveBeenCalled()
  show(true)
  expect(run.mock.calls.map(([change]) => change)).toEqual([
    { path: 'a', revision: 4 },
    { path: 'b', revision: 3 }
  ])
  show(false)
  show(true)
  expect(run).toHaveBeenCalledTimes(2)
})

const options = [{ value: 'one', label: 'One' }]

it.each<[string, string, () => JSX.Element]>([
  [
    'popover',
    'dialog',
    () => {
      const [open, setOpen] = createSignal(false)
      return (
        <Popover open={open()} onOpenChange={setOpen} ariaLabel="Open" trigger="Open">
          <button>Inside</button>
        </Popover>
      )
    }
  ],
  ['menu', 'menu', () => <Menu label="Open" groups={[[{ id: 'one', label: 'One' }]]} />],
  [
    'select',
    'listbox',
    () => <Select ariaLabel="Open" options={options} value={null} onValueChange={() => {}} />
  ],
  [
    'combobox',
    'listbox',
    () => (
      <Combobox
        ariaLabel="Open"
        options={options}
        value={null}
        onValueChange={() => {}}
        query=""
        onQueryChange={() => {}}
      />
    )
  ]
])(
  'closes a %s with its view, and it stays closed when the view is back',
  async (_, role, view) => {
    const show = viewWith(view)
    const trigger =
      screen.queryByRole('combobox', { name: 'Open' }) ??
      screen.getByRole('button', { name: 'Open' })
    trigger.focus()
    fireEvent.click(trigger)
    flush()
    await screen.findByRole(role)
    show(false)
    await waitFor(() => expect(screen.queryByRole(role)).toBeNull())
    show(true)
    expect(screen.queryByRole(role)).toBeNull()
  }
)

it('closes a dialog about its view with it, and keeps any other', async () => {
  const closed = vi.fn()
  const show = viewWith(() => (
    <>
      <Dialog open onOpenChange={() => closed('own')} title="Resize" closesWithView>
        Size
      </Dialog>
      <Dialog open onOpenChange={() => closed('other')} title="New file">
        Name
      </Dialog>
    </>
  ))
  expect(closed).not.toHaveBeenCalled()
  show(false)
  expect(closed).toHaveBeenCalledExactlyOnceWith('own')
})
