import { fireEvent, render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NONE } from '@salpland/catena/graph'
import type { FlowPane } from '../../../app/features/flow/flowPane'
import { closeFlowPanes, ENTITY, openFlowPane } from '../../../app/features/flow/flowPaneFixture'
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
    commandForKey: () => null,
    codeOptions: () => ({})
  } as unknown as FlowServices
  const view = render(() => (
    <FlowEditor
      model={{ getSnapshot: () => pane, subscribe: () => () => {}, commands: services }}
    />
  ))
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
  pane.edit(row)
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

describe('the list', () => {
  it('adds what Enter chooses', async () => {
    const { pane, json, findByRole, queryByRole, container } = await show()
    pane.add(NONE, 900, 0)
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
    expect(pane.layoutError.now).toBeNull()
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
