// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ControllerGraph } from '@salpland/editor-model'
import { NONE, SELECTED } from '@salpland/catena/graph'
import { ControllerCanvas, type ControllerCanvasHost } from './controllerCanvas'

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})
afterEach(() => vi.restoreAllMocks())

const controller = (animations: string[]) =>
  ({
    id: 'controller.animation.bee',
    initial: 'default',
    states: [
      {
        name: 'default',
        animations: animations.map(name => ({ name })),
        onEntry: [],
        onExit: [],
        transitions: [
          { condition: 'query.is_on_ground', target: 'walk' },
          { condition: 'query.is_in_water', target: 'walk' }
        ]
      },
      { name: 'walk', animations: [], onEntry: [], onExit: [], transitions: [] }
    ]
  }) as unknown as ControllerGraph

it('leaves no wire behind when the rows of a state move', () => {
  const canvas = new ControllerCanvas({} as ControllerCanvasHost)
  canvas.show(controller(['idle']), {})
  expect(canvas.graph.wireCount).toBe(2)
  canvas.show(controller(['idle', 'look']), {})
  expect(canvas.graph.wireCount).toBe(2)
  canvas.show(controller([]), {})
  expect(canvas.graph.wireCount).toBe(2)
  canvas.dispose()
})

it('removes one transition with Delete, and nothing with the next one', () => {
  const edit = vi.fn()
  const canvas = new ControllerCanvas({ edit, select() {} } as unknown as ControllerCanvasHost)
  canvas.show(controller([]), {})
  const { graph, view } = canvas
  view.scene.selectedWire = 0
  canvas.remove()
  canvas.remove()
  expect(edit).toHaveBeenCalledTimes(1)
  const node = graph.nodeOfRow(graph.wireFrom(0) >> 1)
  graph.setFlag(node, SELECTED, true)
  view.scene.selectedRow = graph.wireFrom(0) >> 1
  canvas.remove()
  canvas.remove()
  expect(edit).toHaveBeenCalledTimes(2)
  expect(view.scene.selectedRow).toBe(NONE)
  canvas.dispose()
})
