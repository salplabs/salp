// @vitest-environment jsdom
import { createSignal } from '@solidjs/signals'
import { flushPromises, mountOwner } from '../../../test/owner'
import { whenSettled } from '~/runtime/settled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildFlowGraph,
  defaultFlowLayout,
  serializeFlowLayoutDocument
} from '@salpland/editor-flow'
import { createFlowController, type FlowEditorWorkspaceProps } from './runtime/createFlowController'
const cleanup: Array<() => void> = []
afterEach(() => {
  cleanup.splice(0).forEach(dispose => dispose())
  vi.unstubAllGlobals()
})
const id = (name: string) => `event:/minecraft:entity/events/demo:${name}`
async function workspace() {
  const value = {
    'minecraft:entity': {
      events: { 'demo:first': { trigger: 'demo:next' }, 'demo:next': {}, 'demo:far': {} }
    }
  }
  const layout = defaultFlowLayout(buildFlowGraph(value))
  layout.viewport = { x: 0, y: 0, scale: 1 }
  layout.nodes[id('first')] = { x: 0, y: 0 }
  layout.nodes[id('next')] = { x: 1700, y: 0 }
  layout.nodes[id('far')] = { x: 5000, y: 0 }
  let width = 900,
    height = 600,
    measure = () => {}
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(read: () => void) {
        measure = read
      }
      observe() {}
      disconnect() {}
    }
  )
  const canvas = document.createElement('div')
  Object.defineProperties(canvas, {
    clientWidth: { get: () => width },
    clientHeight: { get: () => height }
  })
  const [source, setSource] = createSignal(JSON.stringify(value))
  const props: FlowEditorWorkspaceProps = {
    documentKey: 'culling',
    filePath: 'BP/entities/demo.json',
    get modelValue() {
      return source()
    },
    parseJsonc: JSON.parse,
    layoutValue: serializeFlowLayoutDocument({ 'bp/entities/demo.json': layout })
  }
  const owner = mountOwner(() => createFlowController(props, { expose() {} }))
  cleanup.push(owner.unmount)
  const state = owner.value
  await flushPromises()
  state.commandState.update(draft => {
    draft.canvas = canvas
  })
  await whenSettled()
  const viewport = async (value: { x: number; y: number; scale: number }) => {
    state.commandState.update(draft => {
      draft.viewport = value
    })
    await whenSettled()
  }
  const resize = async (nextWidth: number, nextHeight = height) => {
    width = nextWidth
    height = nextHeight
    measure()
    await whenSettled()
  }
  return {
    state,
    source: async (value: unknown) => {
      setSource(JSON.stringify(value))
      await flushPromises()
    },
    viewport,
    resize,
    ids: () => state.renderedNodeViews().map(view => view.id)
  }
}
describe('Flow canvas culling updates', () => {
  it('tracks tile crossings, zoom, real canvas resize and unavailable size', async () => {
    const { ids, viewport, resize } = await workspace()
    expect(ids()).toContain(id('first'))
    expect(ids()).not.toContain(id('next'))
    await viewport({ x: -10, y: -10, scale: 1 })
    expect(ids()).not.toContain(id('next'))
    await viewport({ x: -900, y: 0, scale: 1 })
    expect(ids()).toContain(id('next'))
    expect(ids()).not.toContain(id('far'))
    await viewport({ x: 0, y: 0, scale: 1 })
    await resize(2100)
    expect(ids()).toContain(id('next'))
    await resize(900)
    expect(ids()).not.toContain(id('next'))
    await viewport({ x: 0, y: 0, scale: 0.1 })
    expect(ids()).toContain(id('far'))
    await viewport({ x: 0, y: 0, scale: 1 })
    expect(ids()).not.toContain(id('far'))
    await resize(900, 0)
    expect(ids()).toContain(id('far'))
    await resize(900, 600)
    expect(ids()).not.toContain(id('far'))
  })
  it('keeps selection and document updates live while culling bounds stay fixed', async () => {
    const { state, source, ids } = await workspace()
    const edge = state.renderedEdgeViews().find(view => view.edge.kind === 'event')!
    expect(ids()).not.toContain(id('far'))
    state.commandState.update(draft => {
      draft.selectedNodeIds = new Set([id('far')])
    })
    await whenSettled()
    expect(ids()).toContain(id('far'))
    state.commandState.update(draft => {
      draft.selectedNodeIds = new Set()
    })
    await whenSettled()
    expect(ids()).not.toContain(id('far'))
    state.commandState.update(draft => {
      draft.selectedEdgeId = edge.id
    })
    await whenSettled()
    expect(state.renderedEdgeViews().find(view => view.id === edge.id)?.selected).toBe(true)
    await source({
      'minecraft:entity': { events: { 'demo:first': {}, 'demo:next': {}, 'demo:far': {} } }
    })
    expect(state.renderedEdgeViews().some(view => view.id === edge.id)).toBe(false)
    expect(ids()).toContain(id('first'))
  })
})
