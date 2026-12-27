import { whenSettled } from '~/runtime/settled'
import { fireEvent, render, within } from '@solidjs/testing-library'
import { flush, OBSERVE } from 'solid-js'

import { expect, it, vi } from 'vitest'
import { createActionRegistry } from '../../../../app/utils/actions'
import { createFlowActionGroups } from '../../../../app/features/flow/flowActions'
import { FlowEditor } from '../../../features/flow/FlowEditor'
import { flowFixture } from './testFixture'

it('retains graph card and port owners across semantic zoom while preserving canonical selection', async () => {
  const f = await flowFixture()
  const view = render(() => <FlowEditor model={f.model} />)
  try {
    flush()
    const node = f.model.getSnapshot().renderedNodeViews.find(node => node.node.kind === 'event')!
    const card = view.container.querySelector(`[data-flow-node-id="${node.id}"]`)!
    const portId = node.ports[0]!.id
    const port = view.container.querySelector(`[data-flow-port-id="${portId}"]`)
    expect(port).not.toBeNull()
    fireEvent.click(card)
    flush()
    const source = f.source.source.value
    for (let step = 0; step < 10; step++) f.model.commands.call('zoomBy', -1)
    flush()
    expect(f.model.getSnapshot().zoomTier).toBe('far')
    expect(view.container.querySelector('[data-flow-zoom]')?.getAttribute('data-flow-zoom')).toBe(
      'far'
    )
    expect(view.container.querySelector(`[data-flow-node-id="${node.id}"]`)).toBe(card)
    expect(view.container.querySelector(`[data-flow-port-id="${portId}"]`)).toBe(port)
    expect(card.getAttribute('aria-pressed')).toBe('true')
    // Far zoom hides card detail with CSS; the card keeps its owner and title.
    expect(view.container.querySelector('[data-tier]')?.getAttribute('data-tier')).toBe('far')
    f.model.commands.call('resetZoom')
    flush()
    expect(f.model.getSnapshot().zoomTier).toBe('detail')
    expect(card.textContent).toContain(node.title)
    expect(f.source.source.value).toBe(source)
  } finally {
    view.unmount()
  }
})

it('ends canceled library drags, focuses graph results and guards read-only insertion', async () => {
  const f = await flowFixture()
  const view = render(() => <FlowEditor model={f.model} />)
  try {
    f.model.commands.set('query', 'health')
    flush()
    const tree = view.getByRole('tree', { name: 'Components' })
    const row = within(tree)
      .getByText('minecraft:health')
      .closest<HTMLElement>('[data-library-placement]')!
    const at = { clientX: 5, clientY: 5, pointerId: 1, button: 0, buttons: 1, isPrimary: true }
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    fireEvent.pointerDown(row, at)
    fireEvent.pointerMove(document, { ...at, clientX: 40 })
    await frame()
    flush()
    expect(f.controller.draggingPlacement()).toMatchObject({
      kind: 'component',
      name: 'minecraft:health'
    })
    fireEvent.keyDown(document, { key: 'Escape' })
    await frame()
    flush()
    expect(f.controller.draggingPlacement()).toBeNull()
    const canvas = view.container.querySelector<HTMLElement>('[data-flow-zoom]')!
    // The entity already has Health, so placing it again selects that node.
    expect(f.model.getSnapshot().selectedNode).toBeFalsy()
    const fromPoint = vi.spyOn(document, 'elementFromPoint').mockReturnValue(canvas)
    try {
      fireEvent.pointerDown(row, at)
      fireEvent.pointerMove(document, { ...at, clientX: 40 })
      await frame()
      fireEvent.pointerUp(document, { ...at, clientX: 40, buttons: 0 })
      await frame()
      await whenSettled()
      flush()
    } finally {
      fromPoint.mockRestore()
    }
    expect(f.controller.draggingPlacement()).toBeNull()
    expect(f.model.getSnapshot().selectedNode?.kind).toBe('component')
    const healthId = f.model.getSnapshot().selectedNode!.id
    f.model.commands.call('clearSelection')
    flush()
    await whenSettled()
    expect(f.model.getSnapshot().selectedNode).toBeFalsy()
    const graph = view.getByRole('tree', { name: 'Graph nodes' })
    fireEvent.click(within(graph).getByText('Health'))
    flush()
    await whenSettled()
    expect(f.model.getSnapshot().selectedNode?.id).toBe(healthId)
    f.updateProps({ readonly: true })
    await whenSettled()
    flush()
    const readonlyRow = within(tree)
      .getByText('minecraft:health')
      .closest<HTMLElement>('[data-library-placement]')!
    fireEvent.pointerDown(readonlyRow, at)
    expect(f.controller.draggingPlacement()).toBeNull()
    const source = f.source.source.value
    fireEvent.click(within(tree).getByText('minecraft:health'))
    fireEvent.click(view.getByRole('button', { name: 'Add event', exact: true }))
    flush()
    expect(f.source.source.value).toBe(source)
    expect(f.model.getSnapshot().eventDialogOpen).toBe(false)
  } finally {
    view.unmount()
  }
})

it('keeps quick-add keyboard focus and scoped selection, then creates through shared history', async () => {
  const f = await flowFixture()
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => <FlowEditor model={f.model} />)
  try {
    f.model.commands.call('openQuickAdd', { x: 30, y: 30 }, 'event')
    await whenSettled()
    const input = within(document.body).getByRole('combobox', { name: 'Trigger event' })
    // The popover moves focus into its field once it has opened.
    await vi.waitFor(() => expect(document.activeElement).toBe(input))
    // ui-sdk links the list and highlights its first result a microtask after it mounts.
    await vi.waitFor(() => expect(input.getAttribute('aria-activedescendant')).toBeTruthy())
    const firstId = input.getAttribute('aria-activedescendant')
    expect(document.getElementById(firstId!)).not.toBeNull()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    await whenSettled()
    expect(document.activeElement).toBe(input)
    expect(document.getElementById(input.getAttribute('aria-activedescendant')!)).not.toBeNull()
    // Keys inside the picker stay away from the canvas shortcuts.
    fireEvent.keyDown(
      within(document.body)
        .getByRole('dialog', { name: 'Trigger event' })
        .querySelector('[data-flow-overlay]')!,
      { key: ' ' }
    )
    flush()
    expect(f.model.getSnapshot().quickAdd?.context).toBe('event')
    fireEvent.input(input, { target: { value: 'demo:keyboard' } })
    await whenSettled()
    fireEvent.keyDown(input, { key: 'Enter' })
    await vi.waitFor(() =>
      expect(JSON.parse(f.source.source.value)['minecraft:entity'].events).toHaveProperty(
        'demo:keyboard'
      )
    )
    expect(f.model.getSnapshot().quickAdd).toBeNull()
    await f.handle.undo?.()
    expect(JSON.parse(f.source.source.value)['minecraft:entity'].events).not.toHaveProperty(
      'demo:keyboard'
    )
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|NO_OWNER|PRIMITIVE_IN_EFFECT_CALLBACK/.test(event.code)
      )
    ).toEqual([])
  } finally {
    view.unmount()
    capture.stop()
  }
})

it('opens node context actions from the actual canvas and deletes through canonical history', async () => {
  const f = await flowFixture()
  const view = render(() => <FlowEditor model={f.model} />)
  try {
    const node = f.model.getSnapshot().graph.nodes.find(node => node.kind === 'component')!
    const card = view.container.querySelector(`[data-flow-node-id="${node.id}"]`)!
    fireEvent.contextMenu(card, { clientX: 30, clientY: 40 })
    await whenSettled()
    const menu = await within(document.body).findByRole('menu', { name: 'Flow graph actions' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete', exact: true }))
    await vi.waitFor(() =>
      expect(
        JSON.parse(f.source.snapshot().source)['minecraft:entity'].components
      ).not.toHaveProperty('minecraft:health')
    )
    await f.handle.undo?.()
    expect(JSON.parse(f.source.snapshot().source)['minecraft:entity'].components).toHaveProperty(
      'minecraft:health'
    )
  } finally {
    view.unmount()
  }
})

it('moves actual graph cards with pointer gestures and restores the layout through Undo', async () => {
  const f = await flowFixture()
  const view = render(() => <FlowEditor model={f.model} />)
  try {
    // Component rows return to their card; free cards keep a dragged position.
    const node = f.model.getSnapshot().renderedNodeViews.find(view => view.node.kind === 'event')!
    const before = { ...f.controller.commandState.snapshot().layout.nodes[node.id]! }
    const source = f.source.snapshot().source
    const card = view.container.querySelector(`[data-flow-node-id="${node.id}"]`)!
    fireEvent.pointerDown(card, { button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(window, { buttons: 1, clientX: 150, clientY: 140 })
    fireEvent.pointerUp(window, { button: 0, clientX: 150, clientY: 140 })
    expect(f.controller.commandState.snapshot().layout.nodes[node.id]).not.toEqual(before)
    await f.handle.flush?.()
    expect(f.source.snapshot().source).toBe(source)
    await f.handle.undo?.()
    expect(f.controller.commandState.snapshot().layout.nodes[node.id]).toEqual(before)
  } finally {
    view.unmount()
  }
})

it('collapses a component group from its native header and restores it through Undo', async () => {
  const f = await flowFixture()
  const view = render(() => <FlowEditor model={f.model} />)
  try {
    const component = f.model
      .getSnapshot()
      .renderedNodeViews.find(view => view.node.kind === 'component')!
    const group = f.model
      .getSnapshot()
      .groupViews.find(view => view.group.id === component.node.groupId)!
    const header = view.container.querySelector(`[data-flow-group-id="${group.group.id}"]`)!
    fireEvent.click(
      within(header as HTMLElement).getByRole('button', { name: `Collapse ${group.name}` })
    )
    await whenSettled()
    expect(f.model.getSnapshot().renderedNodeViews.some(view => view.id === component.id)).toBe(
      false
    )
    await f.handle.flush?.()
    await f.handle.undo?.()
    expect(f.model.getSnapshot().renderedNodeViews.some(view => view.id === component.id)).toBe(
      true
    )
  } finally {
    view.unmount()
  }
})

it('uses the current card selection for canvas keyboard actions before presentation settles', async () => {
  const f = await flowFixture()
  const view = render(() => <FlowEditor model={f.model} />)
  const registry = createActionRegistry()
  const groups = createFlowActionGroups(f.handle.capabilities!.flow!)
  registry.registerSource('flow', { groups: () => groups })
  const keydown = (event: KeyboardEvent) => {
    void registry.handleKeydown(event, { hasProject: true, dirtyCount: 0, editorFocused: true })
  }
  document.addEventListener('keydown', keydown)
  try {
    const node = f.model.getSnapshot().graph.nodes.find(node => node.kind === 'component')!
    fireEvent.click(view.container.querySelector(`[data-flow-node-id="${node.id}"]`)!)
    const canvas = view.getByRole('main', { name: 'Flow graph canvas' })
    fireEvent.keyDown(canvas, { key: 'Delete' })
    await vi.waitFor(() =>
      expect(
        JSON.parse(f.source.snapshot().source)['minecraft:entity'].components
      ).not.toHaveProperty('minecraft:health')
    )
    await f.handle.undo?.()
    expect(JSON.parse(f.source.snapshot().source)['minecraft:entity'].components).toHaveProperty(
      'minecraft:health'
    )
    const minimap = view.getByRole('button', { name: 'Flow overview. Click or drag to navigate.' })
    const before = { ...f.controller.commandState.snapshot().viewport }
    fireEvent.keyDown(minimap, { key: 'ArrowRight' })
    expect(f.controller.commandState.snapshot().viewport).not.toEqual(before)
  } finally {
    document.removeEventListener('keydown', keydown)
    view.unmount()
  }
})

it('toggles shift-click selection once through the full pointer and click sequence', async () => {
  const f = await flowFixture()
  const view = render(() => <FlowEditor model={f.model} />)
  try {
    const nodes = f.model
      .getSnapshot()
      .renderedNodeViews.filter(view => ['component', 'event'].includes(view.node.kind))
    const first = nodes[0]!,
      second = nodes[1]!
    const card = (id: string) => view.container.querySelector(`[data-flow-node-id="${id}"]`)!
    fireEvent.click(card(first.id))
    for (const selected of [true, false]) {
      fireEvent.pointerDown(card(second.id), { button: 0, shiftKey: true })
      expect(
        [...f.controller.commandState.snapshot().selectedNodeIds],
        'after pointerdown'
      ).toEqual(selected ? [first.id, second.id] : [first.id])
      fireEvent.pointerUp(window, { button: 0, shiftKey: true })
      fireEvent.click(card(second.id), { shiftKey: true })
      flush()
      await whenSettled()
      expect(f.model.getSnapshot().selection).toEqual(selected ? [first.id, second.id] : [first.id])
    }
    expect(f.model.getSnapshot().selectedNodeId).toBe(first.id)
  } finally {
    view.unmount()
  }
})

it('adds, flips and removes group chips on an event card and restores them through Undo', async () => {
  const f = await flowFixture()
  const view = render(() => <FlowEditor model={f.model} />)
  try {
    const events = () => JSON.parse(f.source.source.value)['minecraft:entity'].events['demo:start']
    const event = f.model.getSnapshot().renderedNodeViews.find(view => view.node.kind === 'event')!
    const group = f.model
      .getSnapshot()
      .groupViews.find(view => view.group.pointer.endsWith('/angry'))!
    await f.model.commands.call('addGroupChange', event.node.pointer, group.group.id, 'add')
    await vi.waitFor(() => expect(events().add.component_groups).toEqual(['angry']))
    flush()
    const card = () =>
      view.container.querySelector(`[data-flow-node-id="${event.id}"]`) as HTMLElement
    await vi.waitFor(() =>
      expect(within(card()).getByRole('button', { name: 'Change angry to remove' })).toBeTruthy()
    )
    fireEvent.click(within(card()).getByRole('button', { name: 'Change angry to remove' }))
    await vi.waitFor(() => expect(events().remove.component_groups).toEqual(['angry']))
    flush()
    await vi.waitFor(() =>
      expect(within(card()).getByRole('button', { name: 'Remove angry' })).toBeTruthy()
    )
    fireEvent.click(within(card()).getByRole('button', { name: 'Remove angry' }))
    await vi.waitFor(() => expect(events().remove).toBeUndefined())
    await f.handle.undo?.()
    expect(events().remove.component_groups).toEqual(['angry'])
  } finally {
    view.unmount()
  }
})

it('walks the graph with arrow keys and dims what is outside the selected chain', async () => {
  const f = await flowFixture()
  const view = render(() => <FlowEditor model={f.model} />)
  try {
    const event = f.model.getSnapshot().renderedNodeViews.find(view => view.node.kind === 'event')!
    const group = f.model
      .getSnapshot()
      .groupViews.find(view => view.group.pointer.endsWith('/angry'))!
    f.model.commands.call('navigate', 'right')
    flush()
    expect(f.model.getSnapshot().selectedNodeId).toBe(event.id)
    expect(
      view.container
        .querySelector(`[data-flow-group-id="${group.group.id}"]`)
        ?.hasAttribute('data-dimmed')
    ).toBe(true)
    await f.model.commands.call('addGroupChange', event.node.pointer, group.group.id, 'add')
    await vi.waitFor(() => expect(f.model.getSnapshot().focusIds).toContain(group.group.id))
    flush()
    expect(
      view.container
        .querySelector(`[data-flow-group-id="${group.group.id}"]`)
        ?.hasAttribute('data-dimmed')
    ).toBe(false)
    f.model.commands.call('navigate', 'left')
    flush()
    expect(f.model.getSnapshot().selectedNodeId).not.toBe(event.id)
  } finally {
    view.unmount()
  }
})

it('floats a component row only after its drag crosses the movement threshold', async () => {
  const f = await flowFixture()
  const view = render(() => <FlowEditor model={f.model} />)
  try {
    const node = f.model.getSnapshot().graph.nodes.find(node => node.kind === 'component')!
    const row = view.container.querySelector(`[data-flow-node-id="${node.id}"]`)!
    fireEvent.pointerDown(row, { button: 0, clientX: 100, clientY: 100 })
    flush()
    fireEvent.pointerMove(window, { buttons: 1, clientX: 102, clientY: 100 })
    flush()
    await whenSettled()
    expect(f.controller.commandState.snapshot().dragging).toMatchObject({
      nodeId: node.id,
      moved: false
    })
    expect(f.model.getSnapshot().floatingComponentId).toBeNull()
    fireEvent.pointerMove(window, { buttons: 1, clientX: 150, clientY: 140 })
    flush()
    await whenSettled()
    expect(f.controller.commandState.snapshot().dragging).toMatchObject({
      nodeId: node.id,
      moved: true
    })
    expect(f.model.getSnapshot().floatingComponentId).toBe(node.id)
  } finally {
    fireEvent.pointerUp(window, { button: 0, clientX: 150, clientY: 140 })
    view.unmount()
  }
})

it('starts a second drag at the visible row after dropping a component into another group', async () => {
  const f = await flowFixture()
  const view = render(() => <FlowEditor model={f.model} />)
  const component = () =>
    f.model.getSnapshot().renderedNodeViews.find(view => view.node.kind === 'component')!
  const row = () => view.container.querySelector(`[data-flow-node-id="${component().id}"]`)!
  try {
    const group = f.model
      .getSnapshot()
      .groupViews.find(view => view.group.pointer.endsWith('/angry'))!
    const { viewport } = f.model.getSnapshot()
    const to = {
      clientX: viewport.x + (group.rect.x + 30) * viewport.scale,
      clientY: viewport.y + (group.rect.y + 20) * viewport.scale
    }
    fireEvent.pointerDown(row(), { button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(window, { buttons: 1, ...to })
    await whenSettled()
    expect(f.model.getSnapshot().componentDropGroupId).toBe(group.id)
    fireEvent.pointerUp(window, { button: 0, ...to })
    await vi.waitFor(() => expect(component().node.groupId).toBe(group.id))
    const { x, y } = component()
    fireEvent.pointerDown(row(), { button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(window, {
      buttons: 1,
      clientX: 100 + 40 * viewport.scale,
      clientY: 100,
      altKey: true
    })
    await whenSettled()
    expect(component()).toMatchObject({ x: x + 40, y })
  } finally {
    fireEvent.pointerUp(window, { button: 0, clientX: 140, clientY: 100 })
    view.unmount()
  }
})
