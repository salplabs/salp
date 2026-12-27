import { describe, expect, it } from 'vite-plus/test'
import {
  flowNodesInRemovalOrder,
  translateFlowSelection,
  updateFlowSelection
} from './flowSelection'
import type { FlowGraph, FlowNode } from './flowModel'

function node(id: string, pointer: string, kind: FlowNode['kind'] = 'component'): FlowNode {
  return { id, pointer, kind, label: id, value: {}, x: 0, y: 0, color: '#fff' }
}

describe('Flow selection operations', () => {
  it('keeps the primary node inside an additive selection', () => {
    const added = updateFlowSelection(new Set(['a']), 'b', true)
    expect([...added.ids]).toEqual(['a', 'b'])
    expect(added.primaryId).toBe('b')

    const removed = updateFlowSelection(added.ids, 'b', true)
    expect([...removed.ids]).toEqual(['a'])
    expect(removed.primaryId).toBe('a')
  })

  it('removes array siblings from the highest index first', () => {
    const nodes = [
      node('zero', '/events/test/sequence/0'),
      node('two', '/events/test/sequence/2'),
      node('one', '/events/test/sequence/1')
    ]
    expect(flowNodesInRemovalOrder(nodes).map(entry => entry.id)).toEqual(['two', 'one', 'zero'])
  })

  it('removes descendants before their parent', () => {
    const nodes = [
      node('parent', '/events/test/sequence'),
      node('child', '/events/test/sequence/0')
    ]
    expect(flowNodesInRemovalOrder(nodes).map(entry => entry.id)).toEqual(['child', 'parent'])
  })

  it('nudges a group and its children only once', () => {
    const groupNode = node('group:a', '/component_groups/a', 'group')
    const child = {
      ...node('component:a', '/component_groups/a/minecraft:a'),
      groupId: groupNode.id
    }
    const graph: FlowGraph = {
      rootPointer: '',
      errors: [],
      nodes: [groupNode, child],
      edges: [],
      groups: [
        {
          id: groupNode.id,
          label: 'A',
          pointer: groupNode.pointer,
          nodeIds: [child.id],
          x: 10,
          y: 20
        }
      ]
    }
    const layout = {
      viewport: { x: 0, y: 0, scale: 1 },
      nodes: { [groupNode.id]: { x: 10, y: 20 }, [child.id]: { x: 30, y: 60 } },
      groups: { [groupNode.id]: { x: 10, y: 20 } }
    }

    const moved = translateFlowSelection(layout, graph, new Set([groupNode.id, child.id]), {
      x: 10,
      y: -5
    })

    expect(moved.groups[groupNode.id]).toMatchObject({ x: 20, y: 15 })
    expect(moved.nodes[child.id]).toEqual({ x: 40, y: 55 })
  })
  it('moves nested groups with the outermost selected group, once', () => {
    const group = (id: string, nodeIds: string[], parentGroupId?: string) => ({
      id,
      label: id,
      pointer: `/${id}`,
      nodeIds,
      x: 1,
      y: 2,
      ...(parentGroupId ? { parentGroupId } : {})
    })
    const graph: FlowGraph = {
      rootPointer: '',
      errors: [],
      nodes: [
        node('parent', '/parent', 'group'),
        node('shared', '/shared'),
        node('deep', '/deep'),
        node('free', '/free', 'event'),
        node('unplaced', '/unplaced', 'event')
      ],
      edges: [],
      groups: [
        group('parent', ['shared', 'missing']),
        group('child', ['shared', 'deep'], 'parent'),
        group('grandchild', [], 'child'),
        group('other', [])
      ]
    }
    const layout = {
      viewport: { x: 0, y: 0, scale: 1 },
      nodes: {
        parent: { x: 0, y: 0 },
        child: { x: 5, y: 5 },
        shared: { x: 10, y: 10 },
        deep: { x: 20, y: 20 },
        free: { x: 30, y: 30 }
      },
      groups: { child: { x: 5, y: 5, collapsed: true }, other: { x: 9, y: 9 } }
    }
    const before = structuredClone(layout)
    const moved = translateFlowSelection(
      layout,
      graph,
      new Set(['parent', 'child', 'shared', 'free', 'unplaced']),
      { x: 100, y: 10 }
    )

    expect(moved.nodes).toEqual({
      parent: { x: 101, y: 12 },
      child: { x: 105, y: 15 },
      shared: { x: 110, y: 20 },
      deep: { x: 120, y: 30 },
      free: { x: 130, y: 40 },
      unplaced: { x: 100, y: 10 }
    })
    // The unplaced grandchild keeps following the default layout.
    expect(moved.groups).toEqual({
      parent: { x: 101, y: 12 },
      child: { x: 105, y: 15, collapsed: true },
      other: { x: 9, y: 9 }
    })
    expect(layout).toEqual(before)
  })
})
