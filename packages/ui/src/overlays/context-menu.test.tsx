import { AnchoredMenu } from './anchored-menu'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor, within } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { TreeContextMenu } from './context-menu'

it('names its target and moves quick items into an icon bar that runs them after closing', async () => {
  const rename = vi.fn()
  render(() => (
    <TreeContextMenu
      ariaLabel="File actions"
      header={{ icon: 'file', title: 'pig.json', detail: 'BP/entities' }}
      groups={[
        [{ id: 'open', label: 'Open' }],
        [{ id: 'rename', label: 'Rename…', iconName: 'pencil', quick: true, onSelect: rename }]
      ]}
    >
      <div>Files</div>
    </TreeContextMenu>
  ))
  fireEvent.contextMenu(screen.getByText('Files'))
  flush()
  const menu = await screen.findByRole('menu', { name: 'File actions' })
  const header = within(menu).getByRole('group', { name: /pig\.json/ })
  expect(header.textContent).toContain('BP/entities')
  const quick = within(header).getByRole('menuitem', { name: 'Rename…' })
  expect(quick.textContent).toBe('')
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map(item => item.getAttribute('aria-label'))
  ).toEqual(['Rename…', 'Open'])

  fireEvent.click(quick)
  flush()
  expect(rename).not.toHaveBeenCalled()
  await waitFor(() => expect(rename).toHaveBeenCalledOnce())
  expect(screen.queryByRole('menu', { name: 'File actions' })).toBeNull()
})

it.each([true, false])(
  'dispatches anchored actions to both handlers in order (quick %s)',
  async quick => {
    const events: string[] = []
    render(() => (
      <AnchoredMenu
        ariaLabel="Actions"
        at={{ x: 30, y: 20 }}
        onClose={() => events.push('close')}
        onSelect={id => events.push(id)}
        groups={[
          [
            {
              id: 'action',
              label: 'Run',
              quick,
              closeOnSelect: quick ? undefined : false,
              onSelect: () => events.push('item')
            }
          ]
        ]}
      />
    ))
    const action = await screen.findByRole('menuitem', { name: 'Run' })
    fireEvent.click(action)
    flush()
    await waitFor(() =>
      expect(events).toEqual(quick ? ['close', 'item', 'action'] : ['item', 'action'])
    )
    expect(!!screen.queryByRole('menu')).toBe(!quick)
  }
)

it('dispatches nested checkboxes immediately even with a quick hint', async () => {
  const selected = vi.fn()
  render(() => (
    <AnchoredMenu
      ariaLabel="Actions"
      at={{ x: 30, y: 20 }}
      onClose={() => {}}
      onSelect={selected}
      groups={[
        [
          {
            id: 'parent',
            label: 'Parent',
            children: [[{ id: 'toggle', label: 'Check', quick: true, checked: false }]]
          }
        ]
      ]}
    />
  ))
  const parent = await screen.findByRole('menuitem', { name: 'Parent' })
  parent.focus()
  fireEvent.keyDown(parent, { key: 'ArrowRight' })
  flush()
  fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Check' }))
  flush()
  expect(selected).toHaveBeenCalledExactlyOnceWith('toggle')
})
