import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { settled } from '../../test/settled'
import { OutlineNav } from './outline-nav'

const items = [
  { id: 'intro', label: 'Intro', count: 2 },
  { id: 'quest', label: 'Quest', invalid: true },
  { id: 'outro', label: 'Outro' }
]

it('reorders a sortable outline with Space and the arrows and selects as focus moves', async () => {
  const [value, setValue] = createSignal<string | null>('intro')
  const reorder = vi.fn()
  render(() => (
    <OutlineNav
      ariaLabel="Scenes"
      groups={[{ id: 'scenes', items }]}
      value={value()}
      onValueChange={setValue}
      onReorder={reorder}
    />
  ))
  await settled()
  expect(screen.getByRole('listbox', { name: 'Scenes' })).toBeTruthy()
  const intro = screen.getByRole('option', { name: /Intro/ })
  expect(intro.getAttribute('aria-selected')).toBe('true')
  expect(intro.textContent).toContain('2')
  expect(screen.getByLabelText('Has problems')).toBeTruthy()
  intro.focus()
  fireEvent.keyDown(intro, { key: 'ArrowDown' })
  await settled()
  expect(value()).toBe('quest')
  const quest = screen.getByRole('option', { name: /Quest/ })
  fireEvent.keyDown(quest, { key: ' ' })
  fireEvent.keyDown(quest, { key: 'ArrowDown' })
  await settled()
  fireEvent.keyDown(quest, { key: ' ' })
  await settled()
  expect(reorder).toHaveBeenCalledWith({ key: 'quest', from: 1, to: 2 })
})

it('keeps a locked outline in place', async () => {
  const reorder = vi.fn()
  render(() => (
    <OutlineNav
      ariaLabel="Scenes"
      groups={[{ id: 'scenes', items }]}
      value="intro"
      onValueChange={() => {}}
      onReorder={reorder}
      reorderLocked
    />
  ))
  await settled()
  const intro = screen.getByRole('option', { name: /Intro/ })
  intro.focus()
  fireEvent.keyDown(intro, { key: ' ' })
  fireEvent.keyDown(intro, { key: 'ArrowDown' })
  fireEvent.keyDown(intro, { key: ' ' })
  await settled()
  expect(reorder).not.toHaveBeenCalled()
})

it('gives a plain outline one tab stop on the current row and moves past disabled rows', async () => {
  render(() => (
    <OutlineNav
      ariaLabel="Sections"
      groups={[
        {
          id: 'a',
          items: [
            { id: 'one', label: 'One' },
            { id: 'two', label: 'Two', disabled: true }
          ]
        },
        { id: 'b', label: 'More', items: [{ id: 'three', label: 'Three' }] }
      ]}
      value="three"
      onValueChange={() => {}}
    />
  ))
  await settled()
  const one = screen.getByRole('button', { name: 'One' })
  const three = screen.getByRole('button', { name: 'Three' })
  expect(three.getAttribute('aria-current')).toBe('page')
  expect([one, three].map(button => button.tabIndex)).toEqual([-1, 0])
  one.focus()
  fireEvent.keyDown(one, { key: 'ArrowDown' })
  await settled()
  expect(document.activeElement).toBe(three)
  fireEvent.keyDown(three, { key: 'Home' })
  await settled()
  expect(document.activeElement).toBe(one)
})

it('names compact rows by their label and keeps roving focus', async () => {
  const change = vi.fn()
  render(() => (
    <OutlineNav
      compact
      ariaLabel="Kinds"
      groups={[
        {
          id: 'kinds',
          label: 'Start from',
          items: [
            { id: 'entity', label: 'Entities', icon: 'cat' },
            { id: 'block', label: 'Blocks', icon: 'box' }
          ]
        }
      ]}
      value="entity"
      onValueChange={change}
    />
  ))
  await settled()
  const entities = screen.getByRole('button', { name: 'Entities' })
  const blocks = screen.getByRole('button', { name: 'Blocks' })
  expect(entities.getAttribute('aria-current')).toBe('page')
  entities.focus()
  fireEvent.keyDown(entities, { key: 'ArrowDown' })
  await settled()
  expect(document.activeElement).toBe(blocks)
  fireEvent.click(blocks)
  expect(change).toHaveBeenCalledWith('block')
})

it("opens a row's menu on right-click and from the keyboard, and only for rows with commands", async () => {
  const rename = vi.fn()
  render(() => (
    <OutlineNav
      ariaLabel="Scenes"
      groups={[{ id: 'scenes', items }]}
      value="intro"
      onValueChange={() => {}}
      itemMenu={item =>
        item.id === 'outro'
          ? []
          : [[{ id: 'rename', label: `Rename ${item.label}`, onSelect: () => rename(item.id) }]]
      }
    />
  ))
  await settled()
  const quest = screen.getByRole('button', { name: /Quest/ })
  fireEvent.contextMenu(quest)
  flush()
  const menu = await screen.findByRole('menu', { name: 'Scenes actions' })
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Rename Quest' }))
  expect(rename).toHaveBeenCalledWith('quest')
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  // Shift+F10 opens the focused row's menu.
  const intro = screen.getByRole('button', { name: /Intro/ })
  fireEvent.keyDown(intro, { key: 'F10', shiftKey: true })
  flush()
  const again = await screen.findByRole('menu', { name: 'Scenes actions' })
  expect(within(again).getByRole('menuitem', { name: 'Rename Intro' })).toBeTruthy()
  fireEvent.keyDown(again, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  // A row without commands keeps the browser's menu.
  expect(fireEvent.contextMenu(screen.getByRole('button', { name: /Outro/ }))).toBe(true)
  flush()
  expect(screen.queryByRole('menu')).toBeNull()
})

it("opens a sortable row's menu too", async () => {
  const remove = vi.fn()
  render(() => (
    <OutlineNav
      ariaLabel="Layers"
      groups={[{ id: 'layers', items }]}
      value="intro"
      onValueChange={() => {}}
      onReorder={() => {}}
      itemMenu={item => [
        [{ id: 'remove', label: `Remove ${item.label}`, onSelect: () => remove(item.id) }]
      ]}
    />
  ))
  await settled()
  fireEvent.contextMenu(screen.getByRole('option', { name: /Quest/ }))
  flush()
  const menu = await screen.findByRole('menu', { name: 'Layers actions' })
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Remove Quest' }))
  expect(remove).toHaveBeenCalledWith('quest')
})

it("runs a group header's action and opens its menu without moving the selection", async () => {
  const add = vi.fn()
  const pick = vi.fn()
  const change = vi.fn()
  render(() => (
    <OutlineNav
      ariaLabel="Parts"
      groups={[
        {
          id: 'sounds',
          label: 'Sounds',
          action: { label: 'Add sound effect', tooltip: 'Add', onSelect: add },
          items: [{ id: 'step', label: 'step' }]
        },
        {
          id: 'controllers',
          label: 'Controllers',
          action: {
            label: 'Add controller',
            tooltip: 'Add',
            menu: [[{ id: 'new', label: 'New controller', onSelect: pick }]]
          },
          items: [{ id: 'main', label: 'main' }]
        }
      ]}
      value="step"
      onValueChange={change}
    />
  ))
  await settled()
  const sounds = screen.getByRole('group', { name: 'Sounds' })
  fireEvent.click(within(sounds).getByRole('button', { name: 'Add sound effect' }))
  expect(add).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: 'Add controller' }))
  await settled()
  fireEvent.click(await screen.findByRole('menuitem', { name: 'New controller' }))
  await waitFor(() => expect(pick).toHaveBeenCalledOnce())
  expect(change).not.toHaveBeenCalled()
})
