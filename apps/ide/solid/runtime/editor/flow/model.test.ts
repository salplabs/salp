import { fireEvent, render, screen } from '@solidjs/testing-library'
import { flush, OBSERVE } from 'solid-js'
import { FlowEditor } from '../../../features/flow/FlowEditor'
import { describe, expect, it, vi } from 'vitest'
import { whenSettled } from '../../../../app/runtime/settled'
import { flowFixture } from './testFixture'

describe('native Flow model over canonical resources', () => {
  it('edits source and layout through the existing shared transaction history', async () => {
    const f = await flowFixture()
    expect(f.model.getSnapshot().graph.nodes.some(node => node.kind === 'component')).toBe(true)
    expect(await f.model.commands.call('addEvent', 'demo:new', {}, { x: 300, y: 180 })).toBe(true)
    expect(JSON.parse(f.source.source.value)['minecraft:entity'].events).toHaveProperty('demo:new')
    const selected = f.model.getSnapshot().selectedNodeId
    expect(selected).toContain('demo:new')
    await f.handle.undo?.()
    expect(JSON.parse(f.source.source.value)['minecraft:entity'].events).not.toHaveProperty(
      'demo:new'
    )
    await f.handle.redo?.()
    expect(JSON.parse(f.source.source.value)['minecraft:entity'].events).toHaveProperty('demo:new')
    expect(f.model.getSnapshot().selectedNodeId).toBe(selected)
    await f.handle.flush?.()
    expect(JSON.parse(f.layout.source.value).layouts['bp/entities/demo.json']).toBeDefined()
    expect(f.state).toHaveBeenCalled()
  })

  it('keeps canvas gestures and panel changes in the existing view state and undo owner', async () => {
    const f = await flowFixture()
    const node = f.model.getSnapshot().graph.nodes.find(node => node.kind === 'event')!
    f.model.commands.call('selectNodeById', node.id)
    flush()
    const before = f.model.getSnapshot().renderedNodeViews.find(view => view.id === node.id)!.x
    f.handle.capabilities?.flow?.nudgeSelection?.(20, 0)
    flush()
    expect(f.controller.selectedNodeIds().has(node.id)).toBe(true)
    expect(f.controller.renderedNodeViews().find(view => view.id === node.id)!.x).toBe(before + 20)
    expect(f.model.getSnapshot().renderedNodeViews.find(view => view.id === node.id)!.x).toBe(
      before + 20
    )
    await f.handle.flush?.()
    expect(f.model.getSnapshot().renderedNodeViews.find(view => view.id === node.id)!.x).toBe(
      before + 20
    )
    await f.handle.undo?.()
    expect(f.model.getSnapshot().renderedNodeViews.find(view => view.id === node.id)!.x).toBe(
      before
    )
    f.model.commands.panels.setCollapsed('inspector', true)
    flush()
    expect(f.model.getSnapshot().panels.state.collapsed.inspector).toBe(true)
    expect(f.model.getSnapshot().selection).toEqual([node.id])
  })

  it('projects a serializable snapshot without resource owners and rejects retained mutations after retirement', async () => {
    const f = await flowFixture()
    const snapshot = f.model.getSnapshot()
    expect(() => JSON.stringify(snapshot)).not.toThrow()
    expect(snapshot).not.toHaveProperty('sourceResource')
    const commit = vi.spyOn(f.source, 'transform')
    f.dispose()
    expect(f.model.commands.call('addEvent', 'demo:retired')).toBeUndefined()
    f.model.commands.set('query', 'retired')
    f.model.commands.panels.setOpen('inspector', false)
    expect(f.model.getSnapshot().query).toBe('')
    expect(f.model.getSnapshot().panels.state.open.inspector).toBe(true)
    expect(commit).not.toHaveBeenCalled()
  })
})

it('renders the native canvas and creates an event through its Solid dialog against the real model', async () => {
  const f = await flowFixture()
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => FlowEditor({ model: f.model }))
  try {
    flush()
    expect(view.container.querySelector('[data-native-flow-editor]')).not.toBeNull()
    expect(view.container.querySelector('[data-flow-canvas]')).not.toBeNull()
    expect(view.container.querySelectorAll('[data-flow-node]').length).toBeGreaterThan(0)
    const node = f.model
      .getSnapshot()
      .renderedNodeViews.find(node => node.node.kind === 'component')!
    fireEvent.click(view.container.querySelector(`[data-flow-node-id="${node.id}"]`)!)
    flush()
    await whenSettled()
    expect(f.model.getSnapshot().connectionError).toBeNull()
    expect(f.model.getSnapshot().selectedNodeId).toBe(node.id)
    f.model.commands.call('addNewEvent')
    flush()
    const field = screen.getByRole('textbox', { name: 'Event name' })
    fireEvent.input(field, { target: { value: 'demo:solid' } })
    flush()
    fireEvent.keyDown(field, { key: 'Enter' })
    await vi.waitFor(() =>
      expect(JSON.parse(f.source.source.value)['minecraft:entity'].events).toHaveProperty(
        'demo:solid'
      )
    )
    flush()
    expect(f.model.getSnapshot().eventDialogOpen).toBe(false)
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|NO_OWNER|PRIMITIVE_IN_EFFECT_CALLBACK|REACTIVE_WRITE_IN_OWNED_SCOPE/.test(
          event.code
        )
      )
    ).toEqual([])
  } finally {
    view.unmount()
    capture.stop()
  }
})

it('adds a group reference and undoes through the original source owner', async () => {
  const f = await flowFixture()
  const view = render(() => FlowEditor({ model: f.model }))
  try {
    flush()
    const views = f.model.getSnapshot().renderedNodeViews
    const event = views.find(view => view.node.kind === 'event')!
    const group = views.find(
      view => view.node.kind === 'group' && view.node.pointer.endsWith('/angry')
    )!
    // Group references are chips; adding one is a single source transaction on the event.
    await f.model.commands.call('addGroupChange', event.node.pointer, group.node.id, 'add')
    await vi.waitFor(() =>
      expect(
        JSON.parse(f.source.source.value)['minecraft:entity'].events['demo:start'].add
          .component_groups
      ).toContain('angry')
    )
    await f.handle.undo?.()
    expect(
      JSON.parse(f.source.source.value)['minecraft:entity'].events['demo:start'].add
    ).toBeUndefined()
  } finally {
    view.unmount()
  }
})

it('preserves destructive command tone through the native context menu projection', async () => {
  const f = await flowFixture()
  const node = f.model.getSnapshot().graph.nodes.find(node => node.kind === 'component')!
  f.model.commands.call('selectNodeById', node.id)
  f.controller.commandState.update(next => {
    next.contextTarget = {
      kind: 'node',
      nodeId: node.id,
      world: { x: 0, y: 0 },
      screen: { x: 0, y: 0 }
    }
  })
  flush()
  await whenSettled()
  expect(
    f.model
      .getSnapshot()
      .menus.flat()
      .find(item => item.label === 'Delete')
  ).toMatchObject({ tone: 'danger', disabled: false })
})

it('captures selection and layout commands immediately before native presentation settles', async () => {
  const f = await flowFixture()
  const node = f.model.getSnapshot().graph.nodes.find(node => node.kind === 'component')!
  const before = f.controller.commandState.snapshot().layout.nodes[node.id]!
  f.model.commands.call('selectNodeById', node.id)
  f.handle.capabilities?.flow?.nudgeSelection?.(20, 0)
  expect(f.controller.commandState.snapshot().selectedNodeId).toBe(node.id)
  expect(f.controller.commandState.snapshot().layout.nodes[node.id]?.x).toBe(before.x + 20)
  await f.handle.flush?.()
  expect(
    JSON.parse(f.layout.snapshot().source).layouts['bp/entities/demo.json'].nodes[node.id].x
  ).toBe(before.x + 20)
  await f.handle.undo?.()
  expect(f.controller.commandState.snapshot().layout.nodes[node.id]?.x).toBe(before.x)
})
