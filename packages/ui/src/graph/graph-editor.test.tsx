import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, it, vi } from 'vite-plus/test'
import { fitGraphViewport, GraphEditor, graphEdgePath, type GraphEditorNode } from './graph-editor'
import { GraphNode } from './graph-node'

const nodes: GraphEditorNode[] = [
  { id: 'idle', x: 0, y: 0, width: 100, height: 40 },
  { id: 'walk', x: 200, y: 0, width: 100, height: 40 }
]

it('fits nodes into a view and draws edges between box borders', () => {
  expect(fitGraphViewport(nodes, 400, 200, 50)).toEqual({ x: 50, y: 80, scale: 1 })
  const edge = graphEdgePath(nodes[0]!, nodes[1]!)
  // A straight edge leaves the first box at its right border and ends at the second's left.
  expect(edge.path.startsWith('M 100 20 Q 150 20 200 20')).toBe(true)
  expect(graphEdgePath(nodes[0]!, nodes[0]!).path).toContain('C')
})

it('selects, deletes and connects nodes, and selects edges', () => {
  const [selected, setSelected] = createSignal<string | null>(null)
  const deleted = vi.fn()
  const connected = vi.fn()
  const view = render(() => (
    <GraphEditor
      ariaLabel="States"
      nodes={nodes}
      edges={[{ id: 'idle->walk', from: 'idle', to: 'walk', label: 'moving' }]}
      selected={selected()}
      onSelect={setSelected}
      onDelete={deleted}
      onConnect={connected}
      renderNode={(node, state) => (
        <GraphNode
          x={node.x}
          y={node.y}
          width={node.width}
          height={node.height}
          accent="var(--salp-accent)"
          title={node.id}
          ariaLabel={node.id}
          selected={state.selected}
        />
      )}
    />
  ))
  const canvas = view.getByRole('main', { name: 'States' })
  fireEvent.click(view.getByRole('button', { name: 'moving' }))
  flush()
  expect(selected()).toBe('idle->walk')
  fireEvent.keyDown(canvas, { key: 'Delete' })
  expect(deleted).toHaveBeenCalledWith('idle->walk')
  // jsdom lays nothing out: the fitted view sits at its 48px margin, scale 1.
  fireEvent.pointerDown(view.getByRole('group', { name: 'idle' }), {
    button: 0,
    pointerId: 1,
    clientX: 10,
    clientY: 10,
    shiftKey: true
  })
  flush()
  expect(selected()).toBe('idle')
  fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 298, clientY: 68 })
  expect(connected).toHaveBeenCalledWith('idle', 'walk')
  fireEvent.keyDown(canvas, { key: 'Escape' })
  flush()
  expect(selected()).toBeNull()
})

it.each([true, false])('discards a canceled drag (connecting: %s)', shiftKey => {
  const connect = vi.fn()
  const move = vi.fn()
  const view = render(() => (
    <GraphEditor
      ariaLabel="States"
      nodes={nodes}
      edges={[]}
      onConnect={connect}
      onMove={move}
      renderNode={node => (
        <span>
          {node.id} at {node.x}
        </span>
      )}
    />
  ))
  const canvas = view.getByRole('main', { name: 'States' })
  const end = { pointerId: 1, clientX: 298, clientY: 68 }
  fireEvent.pointerDown(view.getByText('idle at 0'), {
    button: 0,
    pointerId: 1,
    clientX: 98,
    clientY: 68,
    shiftKey
  })
  fireEvent.pointerMove(canvas, end)
  flush()
  if (!shiftKey) expect(view.getByText('idle at 200')).toBeTruthy()
  fireEvent.pointerCancel(canvas, end)
  flush()
  fireEvent.pointerUp(canvas, end)
  expect(connect).not.toHaveBeenCalled()
  expect(move).not.toHaveBeenCalled()
  expect(view.getByText('idle at 0')).toBeTruthy()
})

it('connects to the topmost of two overlapping cards', () => {
  const connect = vi.fn()
  const view = render(() => (
    <GraphEditor
      ariaLabel="States"
      nodes={[...nodes, { ...nodes[1]!, id: 'run' }]}
      edges={[]}
      onConnect={connect}
      renderNode={node => <span>{node.id}</span>}
    />
  ))
  fireEvent.pointerDown(view.getByText('idle'), {
    button: 0,
    pointerId: 1,
    clientX: 68,
    clientY: 68,
    shiftKey: true
  })
  fireEvent.pointerUp(view.getByRole('main'), { pointerId: 1, clientX: 298, clientY: 68 })
  expect(connect).toHaveBeenCalledExactlyOnceWith('idle', 'run')
})

it.each(['walk', 'idle'])('separates parallel transition labels and hit paths to %s', to => {
  const view = render(() => (
    <GraphEditor
      ariaLabel="States"
      nodes={nodes}
      edges={['fast', 'slow'].map(id => ({ id, from: 'idle', to, label: id }))}
      onSelect={() => {}}
      renderNode={node => <span>{node.id}</span>}
    />
  ))
  const paths = view.getAllByRole('button').map(button => button.getAttribute('d'))
  expect(new Set(paths).size).toBe(2)
  const labels = [...view.container.querySelectorAll('text')].map(text => text.getAttribute('y'))
  expect(new Set(labels).size).toBe(2)
})

it('stacks long labels for vertical transitions and fits repeated loops above the top card', () => {
  const view = render(() => (
    <GraphEditor
      ariaLabel="States"
      nodes={[nodes[0]!, { ...nodes[1]!, x: 0, y: 198 }]}
      edges={['walk', 'idle'].flatMap(to =>
        ['first', 'second'].map(id => ({
          id: id + to,
          from: 'idle',
          to,
          label: id + ' variable.condition'
        }))
      )}
      renderNode={node => <span>{node.id}</span>}
    />
  ))
  const canvas = view.getByRole('main')
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 334))
  fireEvent.keyDown(canvas, { key: 'f' })
  flush()
  const transform = canvas.querySelector('svg > g')!.getAttribute('transform')!
  const [, y, scale] = /translate\(\S+ (\S+)\) scale\((\S+)\)/.exec(transform)!
  const positions = [...canvas.querySelectorAll('text')].map(text => Number(text.getAttribute('y')))
  expect.soft(Math.abs(positions[1]! - positions[0]!)).toBeGreaterThanOrEqual(18)
  expect(Number(y) + Math.min(...positions) * Number(scale)).toBeGreaterThan(12)
})

it('keeps reciprocal labels between tightly spaced vertical nodes', () => {
  const upper = { id: 'idle', x: 0, y: 0, width: 210, height: 140 }
  const lower = { ...upper, id: 'walk', y: 170 }
  expect(graphEdgePath(lower, upper, 28).labelY).toBeGreaterThan(upper.height)
})
