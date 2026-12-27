import { describe, expect, it } from 'vite-plus/test'
import { isFlowResponseNode, readViewStateLayout } from './flowEditorLocalState'
import type { FlowNode } from './flowModel'

describe('flowEditorLocalState', () => {
  it('detects response-family nodes', () => {
    expect(isFlowResponseNode({ kind: 'response' } as FlowNode)).toBe(true)
    expect(isFlowResponseNode({ kind: 'event' } as FlowNode)).toBe(false)
    expect(isFlowResponseNode(undefined)).toBe(false)
  })

  it('reads a stashed layout draft for the matching key', () => {
    const layout = {
      nodes: { event: { x: 42, y: 80 } },
      groups: { actions: { x: 200, y: 30, collapsed: true } },
      viewport: { x: 1, y: 2, scale: 1 }
    }
    const value = { key: 'demo', layout }
    expect(readViewStateLayout(value, 'demo')).toEqual(layout)
    expect(readViewStateLayout(value, 'other')).toBeUndefined()
    expect(readViewStateLayout(null, 'demo')).toBeUndefined()
  })
})
