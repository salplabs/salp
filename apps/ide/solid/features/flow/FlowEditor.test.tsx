import { fireEvent, render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COLLAPSED, NONE } from '@salplabs/catena/graph'
import { EVENT, GROUP } from '@salplabs/editor-flow'
import { singleSelection } from '@salplabs/pegea/document'
import { keyOf, titleOf } from '../../../app/features/flow/flowCards'
import { buttonOf } from '../../../app/features/flow/flowHeaderButtons'
import type { FlowPane } from '../../../app/features/flow/flowPane'
import { closeFlowPanes, ENTITY, openFlowPane } from '../../../app/features/flow/flowPaneFixture'
import { jsonRowCommandForKey } from '../json-form/rowCommands'
import type { FlowServices } from './contracts'
import { FlowEditor } from './FlowEditor'

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})
afterEach(() => {
  closeFlowPanes()
  vi.restoreAllMocks()
})

async function show(source?: string, layout?: string) {
  const opened = await openFlowPane(source, layout)
  const { pane } = opened
  const services = {
    documentKey: 'flow',
    filePath: 'entities/cow.json',
    commandForKey: jsonRowCommandForKey,
    codeOptions: () => ({})
  } as unknown as FlowServices
  const view = render(() => <FlowEditor model={{ pane, services }} />)
  flush()
  return { ...opened, ...view }
}
const type = (field: HTMLElement, value: string) => {
  fireEvent.input(field, { target: { value } })
  flush()
}
const press = (field: HTMLElement, key: string, options = {}) => {
  fireEvent.keyDown(field, { key, ...options })
  flush()
}
const edit = (pane: FlowPane, row: number) => {
  pane.editing.edit(row)
  flush()
}

describe('a value on its card', () => {
  it('is saved once, whether Enter or leaving the field does it', async () => {
    const { pane, header, json, entity, findByRole, queryByRole } = await show()
    edit(pane, header('health') + 1)
    const field = await findByRole('combobox')
    type(field, '15')
    press(field, 'Enter')
    expect(json().components['minecraft:health'].value).toBe(15)
    expect(queryByRole('combobox')).toBeNull()
    expect(entity.transactionEntries('undo')).toHaveLength(1)

    edit(pane, header('health') + 1)
    const again = await findByRole('combobox')
    type(again, '16')
    fireEvent.blur(again)
    flush()
    expect(json().components['minecraft:health'].value).toBe(16)
    expect(entity.transactionEntries('undo')).toHaveLength(2)
  })

  it('stays open while it cannot be used, and Escape forgets it', async () => {
    const { pane, header, json, findByRole, queryByRole } = await show()
    edit(pane, header('health') + 1)
    const field = await findByRole('combobox')
    type(field, 'many')
    press(field, 'Enter')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    press(field, 'Escape')
    expect(queryByRole('combobox')).toBeNull()
    expect(json().components['minecraft:health'].value).toBe(10)
  })

  it('goes on to the next one with Tab', async () => {
    const { pane, header, json, findByRole } = await show()
    edit(pane, header('health') + 1)
    press(await findByRole('combobox'), 'Tab')
    const next = (await findByRole('combobox')) as HTMLInputElement
    expect(next.value).toBe('20')
    type(next, '40')
    press(next, 'Enter')
    expect(json().components['minecraft:health']).toEqual({ value: 10, max: 40 })
  })
})

/** Lays out the canvas, which has no size in tests, and draws a frame. */
const draw = (pane: FlowPane) => {
  Object.defineProperties(pane.view.element, {
    clientWidth: { value: 4000, configurable: true },
    clientHeight: { value: 3000, configurable: true }
  })
  pane.view.measure()
  pane.view.draw()
  flush()
}

describe('buttons in headers', () => {
  it('add a component to the group they belong to', async () => {
    const { pane, card, json, getAllByRole, findByRole } = await show()
    pane.catalogs.catalog.set({
      ...pane.catalogs.catalog.now,
      components: ['minecraft:ageable', 'minecraft:scale'].map(name => ({ name, value: {} }))
    } as typeof pane.catalogs.catalog.now)
    draw(pane)
    expect(getAllByRole('button', { name: /^Add component to/ })).toHaveLength(2)
    const at = pane.buttons.current.now.indexOf(buttonOf(card('demo:baby', GROUP), false))
    fireEvent.click(getAllByRole('button', { name: /^Add component to/ })[at]!)
    flush()
    const dialog = await findByRole('dialog')
    expect(dialog.textContent).not.toMatch(/ageable/i)
    const field = await findByRole('combobox')
    type(field, 'scale')
    await vi.waitFor(() => expect(dialog.querySelector('[data-highlighted]')).not.toBeNull())
    press(field, 'Enter')
    expect(json().component_groups['demo:baby']).toHaveProperty('minecraft:scale')
    expect(json().components).not.toHaveProperty('minecraft:scale')
  })

  it('open the form of a component', async () => {
    const { pane, getByRole, findByRole } = await show()
    draw(pane)
    getByRole('button', { name: 'Edit component Ageable' })
    fireEvent.click(getByRole('button', { name: 'Edit component Health' }))
    flush()
    expect((await findByRole('dialog')).ariaLabel ?? '').toContain('Health')
  })

  it('say which card they belong to, also after a rename', async () => {
    const { pane, header, getByRole } = await show()
    draw(pane)
    getByRole('button', { name: 'Add component to demo:baby' })
    pane.apply(pane.actions.setValue(header('demo:baby'), 'demo:child'))
    draw(pane)
    getByRole('button', { name: 'Add component to demo:child' })
  })

  it('are at the right, where the value of a component leaves them room', async () => {
    const detailOf = async (value: string) => {
      const { pane, card, unmount } = await show(
        ENTITY.replace('{ "value": 10, "max": 20 }', JSON.stringify(value))
      )
      const text = pane.buttons.detail(pane.flow.graph.firstRow[card('health')]!)
      unmount()
      return text
    }
    expect(await detailOf('a value')).toMatch(/^a value\u00a0+$/)
    expect(await detailOf('x'.repeat(100))).toMatch(/^x+…\u00a0+$/)
  })

  it('add to an event what it does not do yet', async () => {
    const { pane, json, getByRole, findByRole } = await show(
      ENTITY.replace('"demo:grown": {}', '"demo:grown": { "sequence": [{}] }')
    )
    pane.catalogs.catalog.set({
      ...pane.catalogs.catalog.now,
      responses: ['randomize', 'sequence'].map(name => ({
        name,
        label: name,
        description: '',
        value: [{}]
      }))
    })
    draw(pane)
    fireEvent.click(getByRole('button', { name: 'Add response to demo:grown' }))
    flush()
    const dialog = await findByRole('dialog')
    expect(dialog.textContent).toContain('randomize')
    expect(dialog.textContent).not.toContain('sequence')
    // Groups can be added as well, but come after what the event does itself.
    expect(dialog.textContent!.indexOf('randomize')).toBeLessThan(
      dialog.textContent!.indexOf('demo:baby')
    )
    const field = await findByRole('combobox')
    type(field, 'randomize')
    await vi.waitFor(() => expect(dialog.querySelector('[data-highlighted]')).not.toBeNull())
    press(field, 'Enter')
    expect(json().events['demo:grown']).toEqual({ sequence: [{}], randomize: [{}] })
  })

  it('open a collapsed group to show what they have added, as one step for undo', async () => {
    const { pane, card, json } = await show()
    const frame = card('demo:baby', GROUP)
    pane.arranging.toggleCollapsed([frame])
    pane.adding.addComponent('minecraft:scale', {}, { x: 0, y: 0 }, frame)
    expect(pane.flow.graph.hasFlag(frame, COLLAPSED)).toBe(false)
    expect(pane.selection.current.now.node).toBe(card('scale'))
    await pane.handle.undo!()
    expect(json().component_groups['demo:baby']).not.toHaveProperty('minecraft:scale')

    pane.arranging.toggleCollapsed([card('demo:baby', GROUP)])
    pane.adding.addComponent('minecraft:ageable', {}, { x: 0, y: 0 }, card('demo:baby', GROUP))
    expect(pane.flow.graph.hasFlag(card('demo:baby', GROUP), COLLAPSED)).toBe(true)
  })

  it('are not there when nothing can be added', async () => {
    const { pane, queryByRole, getAllByRole } = await show()
    draw(pane)
    expect(getAllByRole('button', { name: /^Add component to/ })).toHaveLength(2)
    // The camera has come to rest, so nothing else asks for a frame.
    await new Promise(resolve => setTimeout(resolve, 250))
    pane.setReadonly(true)
    await vi.waitFor(() => expect(queryByRole('button', { name: /^Add component to/ })).toBeNull())
  })
})

describe('a form next to its card', () => {
  const open = async () => {
    const shown = await show()
    edit(shown.pane, shown.header('health'))
    const dialog = await shown.findByRole('dialog')
    const tree = await vi.waitFor(() => {
      const element = dialog.querySelector<HTMLElement>('[role=tree]')!
      expect(element).not.toBeNull()
      return element
    })
    const heading = () => dialog.querySelector('span')!.textContent
    return { ...shown, dialog, tree, heading }
  }

  it('has the keyboard, on the row it was opened for', async () => {
    const { pane, tree, header, findByRole } = await open()
    expect(document.activeElement).toBe(tree)
    expect(tree.querySelector('[aria-selected=true]')?.textContent).toContain('Health')
    pane.overlays.close()
    flush()
    expect(document.activeElement).toBe(pane.view.element)

    pane.editing.edit(header('health') + 1, true)
    flush()
    const next = (await findByRole('dialog')).querySelector('[role=tree]')!
    expect(document.activeElement).toBe(next)
    expect(next.querySelector('[aria-selected=true]')?.textContent).toContain('Value')
  })

  it('keeps the keyboard when the menu that opened it closes', async () => {
    const { pane, card, findByRole } = await show()
    pane.selection.select([card('health')])
    pane.view.element.focus()
    const { box } = pane.flow.graph
    const at = card('health') * 4
    draw(pane)
    // The other mouse button, as the view passes it on once it is up again.
    const { x, y, scale } = pane.view.scene
    const clientX = (box[at]! + 20 - x) * scale
    const clientY = (box[at + 1]! + 10 - y) * scale
    fireEvent.contextMenu(pane.view.element, { button: 2, clientX, clientY })
    flush()
    const items = [...document.querySelectorAll('[role=menuitem]')]
    fireEvent.click(items.find(item => item.textContent?.includes('Edit all properties'))!)
    flush()
    const tree = (await findByRole('dialog')).querySelector('[role=tree]')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(document.activeElement).toBe(tree)
  })

  it('starts with the list of what can be added for a card or a row', async () => {
    const { pane, card, json, findByRole, header } = await show()
    const addTo = async (name: string, node: number, row = NONE) => {
      pane.selection.select([node], row)
      pane.capabilities.addInside()
      flush()
      const dialog = await findByRole('dialog')
      const field = await vi.waitFor(() => {
        const element = document.activeElement as HTMLInputElement
        expect(element.tagName).toBe('INPUT')
        return element
      })
      expect(dialog.contains(field)).toBe(true)
      type(field, name)
      press(field, 'Enter')
      pane.overlays.close()
      flush()
    }
    await addTo('first', card('health'))
    // The value of the health is no group, so this is next to it.
    await addTo('second', card('health'), header('health') + 1)
    expect(json().components['minecraft:health']).toHaveProperty('first')
    expect(json().components['minecraft:health']).toHaveProperty('second')
    pane.setReadonly(true)
    pane.capabilities.addInside()
    expect(pane.overlays.current.now).toBeNull()
  })

  it('goes on to the groups around the component', async () => {
    const { tree, heading, queryByRole, json, entity } = await open()
    press(tree, 'ArrowLeft')
    expect(heading()).toBe('Components')
    // The component is a row like any other now, so it can go away without the form.
    press(tree, 'ArrowDown')
    while (!tree.querySelector('[aria-selected=true]')?.textContent?.includes('Health'))
      press(tree, 'ArrowDown')
    press(tree, 'Delete')
    expect(json().components).not.toHaveProperty('minecraft:health')
    expect(queryByRole('dialog')).not.toBeNull()
    entity.document.history.undo(entity.document, singleSelection(0))
    flush()
    expect(json().components).toHaveProperty('minecraft:health')
    expect(queryByRole('dialog')).not.toBeNull()
  })

  it('has a button that does the same, up to the entity', async () => {
    const { getByRole, heading } = await open()
    const button = getByRole('button', { name: 'Show the group around it' })
    fireEvent.click(button)
    flush()
    expect(heading()).toBe('Components')
    fireEvent.click(button)
    flush()
    expect(heading()).toBe('Entity')
    expect(button.ariaDisabled).toBe('true')
  })

  it('is called the same as its card, also by the key', async () => {
    const { pane, heading, tree } = await open()
    expect(heading()).toBe('Health')
    pane.toggleKeys()
    flush()
    expect(heading()).toBe('health')
    press(tree, 'ArrowLeft')
    expect(heading()).toBe('components')
  })

  it('closes with its component as long as it shows nothing else', async () => {
    const { pane, entity, queryByRole } = await open()
    const form = entity.document.text.toString()
    const from = form.indexOf('"minecraft:health"')
    entity.document.edit({
      changes: [{ from, to: from + 18, insert: entity.document.text.create('"minecraft:other"') }]
    })
    flush()
    expect(pane.overlays.current.now).toBeNull()
    expect(queryByRole('dialog')).toBeNull()
  })
})

describe('the list', () => {
  it('opens for the selected group or event with the keyboard, and gives it back', async () => {
    const { pane, card, json, findByRole } = await show()
    pane.catalogs.catalog.set({
      ...pane.catalogs.catalog.now,
      components: [{ name: 'minecraft:scale', value: {} }],
      responses: [{ name: 'randomize', label: 'randomize', description: '', value: [{}] }]
    } as typeof pane.catalogs.catalog.now)
    const addTo = async (node: number, name: string) => {
      pane.selection.select([node])
      pane.view.element.focus()
      pane.capabilities.addInside()
      flush()
      const dialog = await findByRole('dialog')
      expect(dialog.ariaLabel).toBe(`Add to ${titleOf(pane.flow, node)}`)
      const field = await findByRole('combobox')
      await vi.waitFor(() => expect(document.activeElement).toBe(field))
      type(field, name)
      await vi.waitFor(() => expect(dialog.querySelector('[data-highlighted]')).not.toBeNull())
      press(field, 'Enter')
      expect(document.activeElement).toBe(pane.view.element)
    }
    await addTo(card('demo:baby', GROUP), 'scale')
    expect(json().component_groups['demo:baby']).toHaveProperty('minecraft:scale')
    // The new card is selected, so the next key is for it.
    expect(pane.flow.selected().map(node => keyOf(pane.flow, node))).toEqual(['minecraft:scale'])
    await addTo(card('demo:grown', EVENT), 'randomize')
    expect(json().events['demo:grown']).toHaveProperty('randomize')
  })

  it('adds what Enter chooses', async () => {
    const { pane, json, findByRole, queryByRole, container } = await show()
    pane.adding.add(NONE, 900, 0)
    flush()
    const field = await findByRole('combobox')
    type(field, 'demo:fresh')
    await vi.waitFor(() => expect(container.querySelector('[data-highlighted]')).not.toBeNull())
    press(field, 'Enter')
    expect(json().events).toHaveProperty('demo:fresh')
    expect(queryByRole('dialog')).toBeNull()
  })
})

describe('around the canvas', () => {
  it('offers a new layout file in place of one that is broken', async () => {
    const { pane, places, findByRole, queryByRole } = await show(ENTITY, '{ "version": ')
    const alert = await findByRole('alert')
    expect(alert.textContent).toContain('Moved cards are not saved.')
    fireEvent.click(alert.querySelector('button')!)
    flush()
    expect(pane.files.layoutError.now).toBeNull()
    expect(queryByRole('alert')).toBeNull()
    expect(JSON.parse(places())).toMatchObject({ version: 3 })
  })

  it('cannot add or arrange anything in a read-only file', async () => {
    const { pane, getByRole } = await show()
    pane.setReadonly(true)
    flush()
    const isDisabled = (name: string) => getByRole('button', { name }).ariaDisabled === 'true'
    expect(['Add', 'Arrange cards', 'Find card'].map(isDisabled)).toEqual([true, true, false])
  })

  it('shows a syntax error, and the graph from before it', async () => {
    const { entity, findByText, container } = await show()
    const { length } = entity.document.text
    entity.document.edit({
      changes: [{ from: length - 3, to: length, insert: entity.document.text.create('') }]
    })
    flush()
    await findByText('The file has a syntax error. The graph shows it as it was before.')
    expect(container.querySelector('[data-flow-canvas]')).not.toBeNull()
  })
})
