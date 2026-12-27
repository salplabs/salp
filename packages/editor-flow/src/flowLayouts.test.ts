import { describe, expect, it } from 'vite-plus/test'
import { flowGroupCardHeight, flowNodeSize } from './flowNodeAnatomy'
import { buildFlowGraph } from './flowModel'
import { defaultFlowLayout, flowLayoutHasNodeOcclusion, repairFlowLayout } from './flowLayouts'

function entityWithEvents(count: number) {
  const events: Record<string, unknown> = {}
  for (let i = 0; i < count; i++)
    events[`demo:e${i}`] = {
      sequence: [
        { filters: { test: 'is_baby', value: true }, add: { component_groups: ['demo:adult'] } },
        { trigger: `demo:e${(i + 1) % count}` }
      ]
    }
  return {
    'minecraft:entity': {
      components: { 'minecraft:health': { value: 20 } },
      component_groups: { 'demo:adult': { 'minecraft:movement': { value: 0.2 } } },
      events
    }
  }
}

describe('repairFlowLayout', () => {
  const graph = buildFlowGraph(entityWithEvents(12))

  it('keeps a clean layout unchanged', () => {
    const layout = defaultFlowLayout(graph)
    expect(repairFlowLayout(graph, layout)).toEqual(layout)
  })

  it('separates every free card stacked on one spot', () => {
    const layout = defaultFlowLayout(graph)
    const stacked = { ...layout, nodes: { ...layout.nodes } }
    const events = graph.nodes.filter(node => node.kind === 'event')
    for (const event of events) stacked.nodes[event.id] = { x: 500, y: 100 }
    const repaired = repairFlowLayout(graph, stacked)
    for (let i = 1; i < events.length; i++) {
      const previous = events[i - 1]!
      expect(repaired.nodes[events[i]!.id]!.y).toBeGreaterThanOrEqual(
        repaired.nodes[previous.id]!.y + flowNodeSize(previous, graph).height + 24
      )
    }
    expect(repairFlowLayout(graph, stacked)).toEqual(repaired)
  })

  it('rechecks a higher card after moving past a later neighbor', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': { events: { a: {}, b: {}, c: {}, d: {} } }
    })
    const layout = defaultFlowLayout(graph)
    const events = graph.nodes.filter(node => node.kind === 'event')
    const { width, height } = flowNodeSize(events[0]!, graph)
    // The second card drops below the first. The fourth must clear the
    // third, then the second, even though the second was visited first.
    for (const [i, offset] of [0, 0.75, 1.8, 1.5].entries())
      layout.nodes[events[i]!.id] = { x: 500 + width * offset, y: 100 }
    const repaired = repairFlowLayout(graph, layout)
    expect(repaired.nodes[events[3]!.id]!.y).toBeGreaterThanOrEqual(
      repaired.nodes[events[1]!.id]!.y + height + 24
    )
  })

  it('keeps already placed triggers clear when their parent moves', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': { events: { a: {}, x: { trigger: 'a' }, y: { trigger: 'a' }, d: {} } }
    })
    const layout = defaultFlowLayout(graph)
    for (const node of graph.nodes) {
      if (node.kind === 'group') continue
      if (node.pointer.endsWith('/d')) layout.nodes[node.id] = { x: 500, y: 872 }
      else if (node.kind === 'event' && !node.pointer.endsWith('/a'))
        layout.nodes[node.id] = { x: 1000, y: 1000 }
      else layout.nodes[node.id] = { x: 500, y: 500 }
    }
    const repaired = repairFlowLayout(graph, layout)
    expect(repairFlowLayout(graph, repaired)).toEqual(repaired)
  })

  it('keeps groups clear after moving them sideways past events', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        component_groups: { a: {}, b: {}, c: {} },
        events: { x: {}, y: {} }
      }
    })
    const layout = defaultFlowLayout(graph)
    const groups = graph.groups.filter(group => !group.visualOnly)
    const events = graph.nodes.filter(node => node.kind === 'event')
    for (const [i, x] of [200, 350, 100, 450].entries())
      layout.groups[groups[i]!.id] = { x, y: i === 3 ? 328 : 80 }
    layout.nodes[events[0]!.id] = { x: 402, y: 204 }
    layout.nodes[events[1]!.id] = { x: 178, y: 328 }
    const repaired = repairFlowLayout(graph, layout)
    expect(repairFlowLayout(graph, repaired)).toEqual(repaired)
  })

  it('keeps moved component filters clear of earlier groups', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        component_groups: {
          a: { 'minecraft:breedable': { love_filters: { test: 'is_family', value: 'cow' } } }
        },
        events: { x: {} }
      }
    })
    const layout = defaultFlowLayout(graph)
    for (const group of graph.groups) layout.groups[group.id] = { x: 40, y: 40 }
    for (const node of graph.nodes) {
      if (node.kind === 'component') layout.nodes[node.id] = { x: 46, y: 82 }
      if (node.kind === 'filter') layout.nodes[node.id] = { x: 412, y: 82 }
      if (node.kind === 'event') layout.nodes[node.id] = { x: 120, y: 40 }
    }
    const repaired = repairFlowLayout(graph, layout)
    expect(flowLayoutHasNodeOcclusion(repaired, graph)).toBe(false)
    expect(repairFlowLayout(graph, repaired)).toEqual(repaired)
  })

  it('keeps a nested filter pushed down by events clear of its own group', () => {
    const graph = buildFlowGraph({
      'minecraft:entity': {
        components: {
          'minecraft:breedable': {
            love_filters: { all_of: [{ any_of: [{ test: 'is_family', value: 'cow' }] }] }
          }
        },
        events: { a: {}, b: {}, c: {} }
      }
    })
    const layout = defaultFlowLayout(graph)
    const group = graph.groups.find(group => !group.visualOnly)!
    layout.groups[group.id] = { x: 500, y: 459 }
    for (const node of graph.nodes) {
      if (node.kind === 'component') layout.nodes[node.id] = { x: 506, y: 501 }
      if (node.kind === 'event')
        layout.nodes[node.id] = node.pointer.endsWith('/c') ? { x: 900, y: 200 } : { x: 500, y: 40 }
      if (node.kind === 'filter')
        layout.nodes[node.id] = node.pointer.endsWith('/love_filters')
          ? { x: 900, y: 201 }
          : node.pointer.endsWith('/all_of/0')
            ? { x: 500, y: 41 }
            : { x: 1400, y: 41 }
    }
    const repaired = repairFlowLayout(graph, layout)
    expect(flowLayoutHasNodeOcclusion(repaired, graph)).toBe(false)
    expect(repairFlowLayout(graph, repaired)).toEqual(repaired)
  })

  it('separates stacked groups including the positions of earlier repairs', () => {
    const groups = buildFlowGraph({
      'minecraft:entity': { component_groups: { a: {}, b: {}, c: {} } }
    })
    const layout = defaultFlowLayout(groups)
    const cards = groups.groups.filter(group => !group.visualOnly)
    expect(cards.length).toBeGreaterThanOrEqual(3)
    for (const card of cards) layout.groups[card.id] = { x: 200, y: 80 }
    const repaired = repairFlowLayout(groups, layout)
    for (let i = 1; i < cards.length; i++) {
      const previous = cards[i - 1]!
      expect(repaired.groups[cards[i]!.id]!.y).toBeGreaterThanOrEqual(
        repaired.groups[previous.id]!.y + flowGroupCardHeight(groups, previous) + 40
      )
    }
    expect(repairFlowLayout(groups, repaired)).toEqual(repaired)
  })
})
