import { describe, expect, it } from 'vite-plus/test'
import { buildFlowGraph, type FlowDraftNode } from './flowModel'
import { flowGraphIndex } from './flowGraphIndex'
import {
  flowDraftFor,
  flowValueAt,
  isFlowDraftRoot,
  normalizeFlowConnection,
  type FlowConnectionContext
} from './flowConnectionRules'

const DOCUMENT = {
  'minecraft:entity': {
    component_groups: { adult: {} },
    events: {
      go: { sequence: [{ trigger: 'done' }] },
      done: {}
    }
  }
}

function context(drafts: FlowDraftNode[] = []): FlowConnectionContext {
  return { graph: buildFlowGraph(DOCUMENT, { draftNodes: drafts }), drafts, document: DOCUMENT }
}

function port(ctx: FlowConnectionContext, id: string) {
  const entry = flowGraphIndex(ctx.graph).ports.get(id)
  if (!entry) throw new Error(`Missing port ${id}`)
  return entry
}

describe('normalizeFlowConnection', () => {
  it('accepts a trigger → event link in either drag direction', () => {
    const ctx = context()
    const trigger = port(ctx, 'port:/minecraft:entity/events/go/sequence/0/trigger:trigger')
    const input = port(ctx, 'port:/minecraft:entity/events/go:input')
    const forward = normalizeFlowConnection(ctx, trigger.node, trigger.port, input.node, input.port)
    const backward = normalizeFlowConnection(
      ctx,
      input.node,
      input.port,
      trigger.node,
      trigger.port
    )
    expect(forward?.targetNode.summary).toBe('go')
    expect(backward?.sourcePort.id).toBe(trigger.port.id)
  })

  it('rejects self links and incompatible ports', () => {
    const ctx = context()
    const input = port(ctx, 'port:/minecraft:entity/events/go:input')
    const add = port(ctx, 'port:event:/minecraft:entity/events/done:add')
    expect(normalizeFlowConnection(ctx, input.node, input.port, input.node, input.port)).toBeNull()
    expect(normalizeFlowConnection(ctx, add.node, add.port, input.node, input.port)).toBeNull()
  })

  it('connects group add outputs only to real component groups', () => {
    const ctx = context()
    const add = port(ctx, 'port:event:/minecraft:entity/events/done:add')
    const group = port(ctx, 'port:/minecraft:entity/component_groups/adult:input')
    expect(
      normalizeFlowConnection(ctx, add.node, add.port, group.node, group.port)?.targetNode.kind
    ).toBe('group')
  })

  it('always makes a detached draft the inserted side', () => {
    const draft: FlowDraftNode = {
      id: 'cmd',
      name: 'queue_command',
      label: 'Queue command',
      value: { command: ['say hi'] }
    }
    const ctx = context([draft])
    const hub = port(ctx, 'port:/minecraft:entity/events/done:responses')
    const draftInput = port(ctx, 'port:draft:cmd:response-input')
    for (const [first, second] of [
      [hub, draftInput],
      [draftInput, hub]
    ] as const) {
      const connection = normalizeFlowConnection(
        ctx,
        first.node,
        first.port,
        second.node,
        second.port
      )
      expect(connection).toMatchObject({
        draftInsert: true,
        sourceNode: { id: 'response:draft:cmd' },
        targetNode: { summary: 'done' }
      })
    }
  })

  it('inserts the dragged filter into the other detached membership output', () => {
    const ctx = context(
      ['a', 'b'].map(id => ({
        id,
        name: 'filters',
        label: 'All Of',
        value: { all_of: [] }
      }))
    )
    const a = port(ctx, 'port:draft:a/all_of')
    const b = port(ctx, 'port:draft:b/all_of')
    for (const [first, second] of [
      [a, b],
      [b, a]
    ] as const) {
      expect(
        normalizeFlowConnection(ctx, first.node, first.port, second.node, second.port)
      ).toMatchObject({
        sourceNode: { id: first.node.id },
        targetNode: { id: second.node.id },
        targetPort: { pointer: second.port.pointer },
        draftInsert: true
      })
    }
  })

  it('rejects inserting a detached filter into its own child', () => {
    const ctx = context([
      { id: 'group', name: 'filters', label: 'All Of', value: { all_of: [{ any_of: [] }] } }
    ])
    const root = port(ctx, 'port:draft:group/all_of')
    const child = port(ctx, 'port:draft:group/all_of/0/any_of')
    expect(normalizeFlowConnection(ctx, root.node, root.port, child.node, child.port)).toBeNull()
  })

  it('keeps sequence conditions on existing steps instead of separate steps', () => {
    const draft: FlowDraftNode = {
      id: 'condition',
      name: 'filters',
      label: 'Is Baby',
      value: { test: 'is_baby' }
    }
    const ctx = context([draft])
    const sequence = port(ctx, 'port:/minecraft:entity/events/go/sequence:responses')
    const input = port(ctx, 'port:draft:condition:response-input')
    expect(
      normalizeFlowConnection(ctx, sequence.node, sequence.port, input.node, input.port)
    ).toBeNull()
  })
})

describe('draft helpers', () => {
  it('resolves draft roots and nested draft members', () => {
    const draft: FlowDraftNode = {
      id: 'group',
      name: 'filters',
      label: 'All Of',
      value: { all_of: [{ test: 'is_baby' }] }
    }
    const ctx = context([draft])
    const root = ctx.graph.nodes.find(node => node.pointer === 'draft:group')!
    const member = ctx.graph.nodes.find(node => node.pointer === 'draft:group/all_of/0')!
    expect(flowDraftFor(member, [draft])).toBe(draft)
    expect(isFlowDraftRoot(root, [draft])).toBe(true)
    expect(isFlowDraftRoot(member, [draft])).toBe(false)
  })

  it('reads JSON pointers including escaped segments', () => {
    expect(flowValueAt({ 'a/b': { c: [1, 2] } }, '/a~1b/c/1')).toBe(2)
    expect(flowValueAt({ a: 1 }, '/a/b')).toBeUndefined()
  })
})
