import { render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { ViewShown, whileShown } from './view-shown'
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
