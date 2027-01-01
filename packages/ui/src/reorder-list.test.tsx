import { fireEvent, render, screen } from '@solidjs/testing-library'
import { expect, it, vi } from 'vite-plus/test'
import { settled } from '../test/settled'
import { ReorderHandle, ReorderItem, ReorderList } from './reorder-list'

it('reports a handle drop once with the draft order and leaves the order to the host', async () => {
  const move = vi.fn()
  render(() => (
    <ReorderList value={['a', 'b', 'c']} onValueChange={move}>
      {key => (
        <ReorderItem value={key}>
          <ReorderHandle value={key}>{key}</ReorderHandle>
        </ReorderItem>
      )}
    </ReorderList>
  ))
  await settled()
  const handle = screen.getByRole('button', { name: 'b' })
  handle.focus()
  for (const key of [' ', 'ArrowUp', 'Escape']) fireEvent.keyDown(handle, { key })
  await settled()
  expect(move).not.toHaveBeenCalled()
  for (const key of [' ', 'ArrowUp', ' ']) fireEvent.keyDown(handle, { key })
  await settled()
  expect(move).toHaveBeenCalledExactlyOnceWith(['b', 'a', 'c'], { key: 'b', from: 1, to: 0 })
  expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['a', 'b', 'c'])
})
