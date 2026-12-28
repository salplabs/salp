import { leftPin, NONE, rightPin } from '@salpland/catena/graph'
import { EditorDocument, type Changes } from '@salpland/pegea/document'
import { describe, expect, it } from 'vite-plus/test'
import { type EventSlot, FlowActions, type Question } from './actions'
import { FlowDocument } from './flowDocument'

function open(entity: string) {
  const document = new EditorDocument(entity)
  const flow = new FlowDocument(document)
  const actions = new FlowActions(flow)
  const { graph } = flow
  const pin = (card: string | number, row = 0) => {
    const node =
      typeof card === 'number'
        ? card
        : flow.cardOf(card, false) === NONE
          ? flow.cardOf(card, true)
          : flow.cardOf(card, false)
    return graph.firstRow[node]! + row
  }
  const nodeAt = (pointer: string) => flow.tape.node(flow.tape.find(pointer))
  /** Applies changes, checks that undoing them restores every character, and returns the new text. */
  const apply = (changes: Changes | Question | null) => {
    if (!changes || !Array.isArray(changes)) throw new Error('There are no changes')
    const before = document.text.toString()
    document.edit({ changes })
    const after = document.text.toString()
    expect(flow.isBroken, after).toBe(false)
    document.history.undo(document, null as never)
    expect(document.text.toString()).toBe(before)
    document.history.redo(document, null as never)
    return after
  }
  return { document, flow, actions, pin, nodeAt, apply, graph }
}

const ENTITY = `{
  "minecraft:entity": {
    "components": {
      "minecraft:timer": { "time": 5 } // often
    },
    "component_groups": {
      "a:x": {
        // Why it is here
        "minecraft:is_baby": {}
      },
      "a:y": {},
    },
    "events": {
      "a:one": {},
      "a:two": { "add": { "component_groups": ["a:x"] }, "trigger": "a:one" },
      "a:three": {
        "sequence": [
          { "filters": { "test": "is_baby" } },
          { "remove": { "component_groups": ["a:x", "a:y"] } }
        ]
      }
    }
  }
}
`
const slot = (path: string[], isDefinition = true): EventSlot => ({ path, title: '', isDefinition })

describe('connecting', () => {
  it('wires an event to a group', () => {
    const { actions, pin, apply } = open(ENTITY)
    expect(apply(actions.connect(rightPin(pin('a:one')), leftPin(pin('a:y')))))
      .toContain(`"a:one": {
        "add": {
          "component_groups": ["a:y"]
        }
      },`)
  })

  it('adds to a list that is there, and never twice', () => {
    const { actions, pin, apply } = open(ENTITY)
    expect(actions.connect(rightPin(pin('a:two')), leftPin(pin('a:x')))).toBeNull()
    expect(apply(actions.connect(rightPin(pin('a:two')), leftPin(pin('a:y'))))).toContain(
      '"a:two": { "add": { "component_groups": ["a:x", "a:y"] }, "trigger": "a:one" }'
    )
    expect(
      apply(actions.connect(rightPin(pin('a:two')), leftPin(pin('a:x')), { removes: true }))
    ).toContain('"trigger": "a:one", "remove": {')
  })

  it('changes the step that the wire starts at', () => {
    const { actions, nodeAt, apply, pin } = open(ENTITY)
    const steps = nodeAt('/minecraft:entity/events/a:three/sequence')
    const after = apply(actions.connect(rightPin(pin(steps, 1)), leftPin(pin('a:y'))))
    const { sequence } = JSON.parse(
      after.replace(/\/\/.*/g, '').replace('{},\n    }', '{}\n    }')
    )['minecraft:entity'].events['a:three']
    expect(sequence[0]).toEqual({
      filters: { test: 'is_baby' },
      add: { component_groups: ['a:y'] }
    })
    expect(sequence[1].add).toBeUndefined()
  })

  it('triggers a second event in a sequence', () => {
    const { actions, pin, apply } = open(ENTITY)
    expect(apply(actions.connect(rightPin(pin('a:one')), leftPin(pin('a:three'))))).toContain(
      '"trigger": "a:three"'
    )
    expect(apply(actions.connect(rightPin(pin('a:two')), leftPin(pin('a:three'))))).toMatch(
      /"trigger": "a:one", "sequence": \[\s*\{\s*"trigger": "a:three"\s*\}\s*\]/
    )
  })

  it('creates the slot of a component that has none yet', () => {
    const { actions, nodeAt, pin, apply } = open(ENTITY)
    const timer = nodeAt('/minecraft:entity/components/minecraft:timer')
    const question = actions.connect(rightPin(pin(timer)), leftPin(pin('a:one'))) as Question
    expect(question).toEqual({ kind: 'slot', node: timer, event: 'a:one' })
    expect(apply(actions.answer(question, timer, slot(['time_down_event']))))
      .toContain(`"minecraft:timer": { "time": 5, "time_down_event": {
        "event": "a:one",
        "target": "self"
      } } // often`)
  })

  it('creates the event between a component and a group', () => {
    const { actions, nodeAt, pin, apply, flow } = open(ENTITY)
    const timer = nodeAt('/minecraft:entity/components/minecraft:timer')
    const question = actions.connect(rightPin(pin(timer)), leftPin(pin('a:y')), {
      removes: true
    }) as Question
    expect(question.event).toBe('a:remove_y')
    apply(actions.answer(question, timer, slot(['time_down_event'])))
    expect(flow.tape.value(flow.tape.find('/minecraft:entity/events/a:remove_y'))).toEqual({
      remove: { component_groups: ['a:y'] }
    })
  })

  it('has a group trigger an event with a component that it does not have yet', () => {
    const { actions, pin, apply, flow } = open(ENTITY)
    const question = actions.connect(rightPin(pin('a:y')), leftPin(pin('a:one'))) as Question
    expect(question.kind).toBe('component')
    apply(
      actions.answerWithNew(
        question,
        'minecraft:interact',
        slot(['interactions', '*', 'on_interact']),
        { interactions: [] }
      )
    )
    expect(flow.tape.value(flow.tape.find('/minecraft:entity/component_groups/a:y'))).toEqual({
      'minecraft:interact': { interactions: [{ on_interact: { event: 'a:one', target: 'self' } }] }
    })
  })

  it('redirects a wire in place', () => {
    const { actions, pin, apply, graph } = open(ENTITY)
    const wire = graph.findWire(rightPin(pin('a:two', 1)), leftPin(pin('a:x')))
    expect(apply(actions.redirect(wire, leftPin(pin('a:y'))))).toContain(
      '["a:y"] }, "trigger": "a:one"'
    )
  })
})

describe('removing', () => {
  it('breaks a wire, with what is empty without it', () => {
    const { actions, pin, apply, graph, nodeAt } = open(ENTITY)
    expect(
      apply(actions.disconnect(graph.findWire(rightPin(pin('a:two', 1)), leftPin(pin('a:x')))))
    ).toContain('"a:two": { "trigger": "a:one" }')
    expect(
      apply(actions.disconnect(graph.findWire(rightPin(pin('a:two', 1)), leftPin(pin('a:one')))))
    ).toContain('"a:two": {}')
    const steps = nodeAt('/minecraft:entity/events/a:three/sequence')
    expect(
      apply(actions.disconnect(graph.findWire(rightPin(pin(steps, 4)), leftPin(pin('a:x')))))
    ).toContain('{ "remove": { "component_groups": ["a:y"] } }')
  })

  it('deletes cards with everything that mentions them', () => {
    const { actions, apply, flow } = open(ENTITY)
    const after = apply(
      actions.remove([
        flow.cardOf('a:x', true),
        flow.cardOf('a:y', true),
        flow.cardOf('a:one', false)
      ])
    )
    expect(after).not.toMatch(/a:[xy]|a:one/)
    expect(after).toContain('"a:two": {}')
    expect(flow.graph.wireCount).toBe(1)
  })
})

describe('changing', () => {
  it('renames an event everywhere', () => {
    const { actions, apply, flow, graph } = open(ENTITY)
    const node = flow.cardOf('a:one', false)
    const after = apply(actions.rename(node, 'a:"first"'))
    expect(after).toContain('"trigger": "a:\\"first\\""')
    expect(flow.cardOf('a:"first"', false)).toBe(node)
    expect(graph.firstWire[leftPin(graph.firstRow[node]!)]).not.toBe(NONE)
    expect(actions.rename(node, 'a:two')).toBeNull()
  })

  it('moves a component to another group with its comments', () => {
    const { actions, apply, flow, nodeAt } = open(ENTITY)
    const after = apply(
      actions.moveComponents(
        [nodeAt('/minecraft:entity/components/minecraft:timer')],
        flow.cardOf('a:x', true)
      )
    )
    expect(after).toContain(`"minecraft:is_baby": {},
        "minecraft:timer": { "time": 5 }
      },`)
    expect(flow.tape.childCount(flow.tape.find('/minecraft:entity/components'))).toBe(0)
  })

  it('adds the section that an entity does not have', () => {
    const { actions, apply } = open('{\n\t"minecraft:entity": {\n\t}\n}\n')
    expect(apply(actions.addMember('events', 'a:b', {}))).toBe(
      '{\n\t"minecraft:entity": {\n\t\t"events": {\n\t\t\t"a:b": {}\n\t\t}\n\t}\n}\n'
    )
  })
})

it('never breaks a file or its undo with random actions', () => {
  let seed = 5
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >>> 8) % limit
  }
  let done = 0
  for (let round = 0; round < 30; round++) {
    const { document, flow, actions, graph } = open(ENTITY)
    for (let step = 0; step < 60; step++) {
      const node = graph.order[random(graph.nodeCount)]!
      const other = graph.order[random(graph.nodeCount)]!
      const from = rightPin(graph.firstRow[node]! + random(graph.rowCount[node]!))
      const to = leftPin(graph.firstRow[other]!)
      const action = random(8)
      let changes: Changes | Question | null = null
      if (action < 3) {
        changes = actions.connect(from, to, { removes: random(2) === 0 })
        if (changes && 'event' in changes)
          changes =
            changes.kind === 'slot'
              ? actions.answer(
                  changes,
                  changes.node,
                  slot([['time_down_event'], ['list', '*', 'on'], ['name']][random(3)]!)
                )
              : actions.answerWithNew(changes, `minecraft:new_${random(4)}`, slot(['q']), {})
      } else if (action === 3) {
        const wire = random(graph.wireEnd || 1)
        if (graph.wireEnd && graph.isWire(wire))
          changes = random(2) ? actions.disconnect(wire) : actions.redirect(wire, to)
      } else if (action === 4) changes = random(4) ? null : actions.remove([node, other])
      else if (action === 5) changes = actions.rename(node, `a:name_${random(9)}`)
      else if (action === 6)
        changes = actions.addMember(
          random(2) ? 'events' : 'component_groups',
          `a:new_${random(20)}`,
          {}
        )
      else changes = actions.moveComponents([node], other)
      if (!changes || 'event' in changes) continue
      const before = document.text.toString()
      document.edit({ changes })
      const after = document.text.toString()
      expect(flow.isBroken, `${action}\n${before}\n=====\n${after}`).toBe(false)
      document.history.undo(document, null as never)
      expect(document.text.toString()).toBe(before)
      document.history.redo(document, null as never)
      done++
    }
  }
  expect(done).toBeGreaterThan(400)
})
