import { changesFor } from '@salplabs/json-source/tape'
import { eventSlots } from './slots'
import { leftPin, NONE, rightPin } from '@salplabs/catena/graph'
import { EditorDocument, type Changes } from '@salplabs/pegea/document'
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
  const nodeAt = (pointer: string) => flow.cards.of(flow.tape.find(pointer))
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
    ).toContain('"trigger": "a:one",\n        "remove": {')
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
      /"trigger": "a:one",\n {8}"sequence": \[\s*\{\s*"trigger": "a:three"\s*\}\s*\]/
    )
  })

  it('creates the slot of a component that has none yet', () => {
    const { actions, nodeAt, pin, apply } = open(ENTITY)
    const timer = nodeAt('/minecraft:entity/components/minecraft:timer')
    const question = actions.connect(rightPin(pin(timer)), leftPin(pin('a:one'))) as Question
    expect(question).toEqual({ kind: 'slot', node: timer, event: 'a:one' })
    expect(apply(actions.answer(question, timer, slot(['time_down_event']))))
      .toContain(`"minecraft:timer": {
        "time": 5,
        "time_down_event": {
          "event": "a:one",
          "target": "self"
        }
      } // often`)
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

  it('triggers an event with a new component of an entity without any', () => {
    const { actions, apply, flow } = open('{ "minecraft:entity": { "events": { "a:one": {} } } }')
    const question: Question = { kind: 'component', node: NONE, event: 'a:one' }
    const answer = () =>
      actions.answerWithNew(question, 'minecraft:timer', slot(['time_down_event']), { time: 1 })
    apply(answer())
    expect(flow.tape.value(flow.tape.find('/minecraft:entity/components'))).toEqual({
      'minecraft:timer': { time: 1, time_down_event: { event: 'a:one', target: 'self' } }
    })
    expect(answer()).toBeNull()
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

  it('refuses a move or copy that would put two timers in one group', () => {
    const { actions, flow, nodeAt } = open(
      ENTITY.replace('"minecraft:is_baby": {}', '"minecraft:timer": { "time": 8 }')
    )
    const timers = [
      nodeAt('/minecraft:entity/components/minecraft:timer'),
      nodeAt('/minecraft:entity/component_groups/a:x/minecraft:timer')
    ]
    expect(actions.moveComponents(timers, flow.cardOf('a:y', true))).toBeNull()
    expect(actions.copy(timers)).toBeNull()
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

describe('editing on a card', () => {
  const rowOf = (flow: FlowDocument, node: number, label: string) => {
    const { graph } = flow
    const first = graph.firstRow[node]!
    for (let row = first; row < first + graph.rowCount[node]!; row++)
      if (flow.label(row) === label) return row
    throw new Error(`There is no ${label}`)
  }

  it('changes the value of a component where it is', () => {
    const { actions, flow, nodeAt, apply } = open(ENTITY)
    const timer = nodeAt('/minecraft:entity/components/minecraft:timer')
    const row = rowOf(flow, timer, 'Time')
    expect(actions.valueOf(row)).toEqual({ kind: 'number', value: 5 })
    expect(actions.setValue(row, 5)).toBeNull()
    expect(apply(actions.setValue(row, 8))).toContain('{ "time": 8 } // often')
  })

  it('renames an event, and lets a trigger name another one', () => {
    const { actions, flow, pin, apply } = open(ENTITY)
    const after = apply(actions.setValue(pin('a:one'), 'a:first'))
    expect(after).toContain('"a:first": {}')
    expect(after).toContain('"trigger": "a:first"')
    const row = rowOf(flow, flow.cardOf('a:two', false), 'Trigger')
    expect(actions.valueOf(row)).toEqual({ kind: 'event', value: 'a:first' })
    expect(apply(actions.setValue(row, 'a:new'))).toContain('"trigger": "a:new"')
  })

  it('gives a step a weight only where steps have one', () => {
    const { actions, nodeAt, pin, apply } = open(
      ENTITY.replace('"a:one": {}', '"a:one": { "randomize": [{}] }')
    )
    const steps = nodeAt('/minecraft:entity/events/a:one/randomize')
    expect(apply(actions.setValue(pin(steps, 1), 4))).toContain('"weight": 4')
    const others = nodeAt('/minecraft:entity/events/a:three/sequence')
    expect(actions.valueOf(pin(others, 1))).toBeNull()
  })

  it('adds a step with what it does', () => {
    const { actions, flow, nodeAt, pin, apply } = open(
      ENTITY.replace('"a:one": {}', '"a:one": { "randomize": [{ "weight": 30 }] }')
    )
    const steps = nodeAt('/minecraft:entity/events/a:one/randomize')
    const added = (value: number) =>
      (flow.tape.value(flow.entryOf(steps)) as unknown[])[value] as object
    apply(actions.addStep(steps, actions.responseTo(leftPin(pin('a:two')), false)))
    expect(added(1)).toEqual({ weight: 1, trigger: 'a:two' })
    apply(actions.addStep(steps, actions.responseTo(leftPin(pin('a:x')), true)))
    expect(added(2)).toEqual({ weight: 1, remove: { component_groups: ['a:x'] } })
    apply(actions.addStep(steps))
    expect(added(3)).toEqual({ weight: 1 })
  })

  it('keeps the card of a list that has lost its last step', () => {
    const { actions, flow, nodeAt, pin, apply } = open(
      ENTITY.replace('"a:one": {}', '"a:one": { "first_valid": [{}] }')
    )
    const pointer = '/minecraft:entity/events/a:one/first_valid'
    const steps = nodeAt(pointer)
    expect(apply(actions.removeEntries([flow.entryOfRow(pin(steps, 1))]))).toContain(
      '"first_valid": []'
    )
    expect(nodeAt(pointer)).toBe(steps)
    expect(flow.detail(pin('a:one', 1))).toBe('0 steps')
    expect(apply(actions.addStep(steps, { trigger: 'a:two' }))).toMatch(
      /"first_valid": \[\s*\{\s*"trigger": "a:two"\s*\}\s*\]/
    )
  })

  it('has a wire remove what it added', () => {
    const { actions, graph, pin, apply } = open(ENTITY)
    const wire = graph.firstWire[leftPin(pin('a:x'))]!
    const flipped = [wire, graph.nextWire[wire * 2 + 1]!].find(at => graph.wireStyle(at) === 1)!
    expect(apply(actions.flip(flipped))).toContain('"a:two": { "remove": {')
  })

  it('moves a name between lists that are both there', () => {
    const source = ENTITY.replace(
      '"a:one": {}',
      '"a:one": { "add": { "component_groups": ["a:x"] }, "remove": { "component_groups": ["a:y"] } }'
    )
    const { actions, graph, pin, apply, flow } = open(source)
    const events = () => JSON.parse(JSON.stringify(flow.tape.value(flow.entity))).events
    const wireFrom = (row: number) => graph.firstWire[rightPin(pin('a:one', row))]!
    apply(actions.flip(wireFrom(1)))
    expect(events()['a:one']).toEqual({ remove: { component_groups: ['a:y', 'a:x'] } })
    apply(actions.flip(wireFrom(1)))
    expect(Object.keys(events()['a:one']).sort()).toEqual(['add', 'remove'])
  })
})

describe('forms', () => {
  it('writes what a form changes, with everything on the way there', () => {
    const { flow, apply } = open(ENTITY)
    const timer = '/minecraft:entity/components/minecraft:timer'
    expect(
      apply(
        changesFor(flow.tape, {
          kind: 'set',
          pointer: `${timer}/time_down_event/event`,
          value: 'a:one'
        })
      )
    ).toContain('"time": 5,\n        "time_down_event": {')
    apply(changesFor(flow.tape, { kind: 'append', pointer: `${timer}/list`, value: 1 }))
    expect(
      apply(changesFor(flow.tape, { kind: 'append', pointer: `${timer}/list`, value: 2 }))
    ).toContain('"list": [1, 2]')
    expect(
      apply(changesFor(flow.tape, { kind: 'rename', pointer: `${timer}/list`, key: 'other' }))
    ).toContain('"other": [1, 2]')
    expect(
      apply(changesFor(flow.tape, { kind: 'remove', pointer: `${timer}/other` }))
    ).not.toContain('other')
  })
})

describe('copies', () => {
  it('keeps an event named __proto__ on the clipboard', () => {
    const { actions, flow } = open('{"events":{"__proto__":{"trigger":"start"}}}')
    const clip = actions.copy([flow.cardOf('__proto__', false)])
    expect(Object.keys(clip!.events!)).toEqual(['__proto__'])
    expect(clip!.events!['__proto__']).toEqual({ trigger: 'start' })
  })

  it('gives copies new names, also where they mention each other', () => {
    const { actions, flow, apply } = open(ENTITY)
    const clip = actions.copy([
      flow.cardOf('a:one', false),
      flow.cardOf('a:two', false),
      flow.cardOf('a:x', true)
    ])!
    apply(actions.paste(clip, NONE))
    const { events, component_groups: groups } = flow.tape.value(flow.entity) as never as Record<
      string,
      Record<string, unknown>
    >
    expect(groups!['a:x_2']).toEqual({ 'minecraft:is_baby': {} })
    expect(events!['a:two_2']).toEqual({
      add: { component_groups: ['a:x_2'] },
      trigger: 'a:one_2'
    })
  })

  it('adds components to the chosen frame unless it has them', () => {
    const { actions, flow, nodeAt, apply } = open(ENTITY)
    const clip = actions.copy([nodeAt('/minecraft:entity/components/minecraft:timer')])!
    apply(actions.paste(clip, flow.cardOf('a:y', true)))
    expect(flow.tape.value(flow.entryOf(flow.cardOf('a:y', true)))).toEqual({
      'minecraft:timer': { time: 5 }
    })
    expect(actions.paste(clip, flow.cardOf('a:y', true))).toBeNull()
  })
})

it('moves the start of a wire to another event', () => {
  const { actions, graph, pin, apply, flow } = open(ENTITY)
  const wire = graph.firstWire[rightPin(pin('a:two', 1))]!
  apply(actions.rewire(wire, rightPin(pin('a:one')), graph.wireTo(wire)) as never)
  const events = (flow.tape.value(flow.entity) as { events: Record<string, unknown> }).events
  expect(events['a:one']).toEqual({ add: { component_groups: ['a:x'] } })
  expect(events['a:two']).toEqual({ trigger: 'a:one' })
})

it('removes everything at a pin, and nothing next to it', () => {
  const source = ENTITY.replace(
    '"a:one": {}',
    '"a:one": { "add": { "component_groups": ["a:x", "a:y"] }, "trigger": "a:two" }'
  )
  const { actions, flow, pin, apply } = open(source)
  apply(actions.disconnectAll(rightPin(pin('a:one', 1))))
  const events = () => (flow.tape.value(flow.entity) as { events: Record<string, unknown> }).events
  expect(events()['a:one']).toEqual({ trigger: 'a:two' })
  apply(actions.disconnectAll(leftPin(pin('a:two'))))
  expect(events()['a:one']).toEqual({})
})

describe('comments between values', () => {
  const events = (inner: string) => `{ "minecraft:entity": { "events": {
  ${inner}
} } }`

  it('does not take a comma behind a later comment for its own', () => {
    const source = events(`"a:one": { "weight": 1, "trigger": "a:three" /* one */ },
  "a:two": { "add": { "component_groups": ["a:x"] } } /* two */,
  "a:three": {}`)
    const { actions, apply, pin } = open(source)
    const text = apply(actions.disconnectAll(leftPin(pin('a:three'))))
    expect(text).toContain('"a:two": { "add": { "component_groups": ["a:x"] } } /* two */,')
    expect(text).not.toContain('"trigger"')
  })

  it('finds a comma behind a long comment', () => {
    const { actions, nodeAt, apply } = open(
      events(`"a:one": {} /* ${'x'.repeat(9000)}, */,\n  "a:two": {}`)
    )
    const text = apply(actions.remove([nodeAt('/minecraft:entity/events/a:one')]))
    expect(text).toContain('"a:two": {}')
    expect(text).not.toContain('a:one')
  })
})

describe('pasting names', () => {
  it('never writes one twice', () => {
    const { actions, apply } = open(ENTITY)
    const clip = { events: { 'a:one': {}, 'a:one_2': { trigger: 'a:one' } } }
    const { events } = JSON.parse(
      apply(actions.paste(clip, NONE))
        .replaceAll(/\/\/.*/g, '')
        .replaceAll(/,(\s*})/g, '$1')
    )['minecraft:entity']
    expect(events['a:one_2']).toEqual({ trigger: 'a:one_3' })
    expect(events['a:one_3']).toEqual({})
  })

  it('follows them into the short forms', () => {
    const { actions, apply } = open(ENTITY)
    const clip = { component_groups: { 'a:x': {} }, events: { 'a:new': { add: ['a:x'] } } }
    expect(apply(actions.paste(clip, NONE))).toContain('"add": ["a:x_2"]')
  })
})

it('remembers a renamed card by its new name', () => {
  const { actions, flow, document, graph, nodeAt } = open(ENTITY)
  const node = nodeAt('/minecraft:entity/events/a:one')
  graph.moveNode(node, 3000, 700)
  document.edit({ changes: actions.rename(node, 'a:other')! })
  document.edit({ changes: actions.remove([flow.cardOf('a:other', false)])! })
  document.history.undo(document, null as never)
  const back = flow.cardOf('a:other', false)
  expect([graph.box[back * 4], graph.box[back * 4 + 1]]).toEqual([3000, 700])
})

it('draws and edits each selected rider event independently when the schema arrives', () => {
  const component = 'minecraft:addrider'
  const standard = 'blightbound:standard'
  const leave = 'blightbound:leave'
  const riders = [standard, leave, leave, leave].map(spawn_event => ({ spawn_event }))
  const source = JSON.stringify({
    components: { [component]: { riders, unrelated: { spawn_event: leave }, note: leave } },
    events: { [standard]: {}, [leave]: {} }
  })
  const { graph, flow, nodeAt, pin, apply, actions } = open(source)
  const slots = eventSlots([{ path: [component, 'riders', '*', 'spawn_event'], titles: [] }])
  const node = nodeAt('/components/' + component)
  flow.setTriggers(slots)
  const wire = (index: number) => graph.firstWire[rightPin(pin(node, index + 1))]!
  expect(graph.wireCount).toBe(4)
  for (const [index, rider] of riders.entries()) {
    expect(graph.wireTo(wire(index))).toBe(leftPin(pin(rider.spawn_event)))
    expect(flow.tape.pointer(flow.links.entryOfWire(wire(index)))).toBe(
      '/components/minecraft:addrider/riders/' + index + '/spawn_event'
    )
  }
  const changed = apply(actions.redirect(wire(2), leftPin(pin(standard))))
  expect(JSON.parse(changed).components[component].riders[2]).toEqual(riders[0])
  expect(graph.wireTo(wire(2))).toBe(leftPin(pin(standard)))
  const renamed = apply(actions.rename(flow.cardOf(leave, false), 'exit'))
  expect(JSON.parse(renamed).components[component]).toEqual({
    riders: [riders[0], { spawn_event: 'exit' }, riders[0], { spawn_event: 'exit' }],
    unrelated: { spawn_event: leave },
    note: leave
  })
  const removed = apply(actions.disconnect(wire(1)))
  expect(JSON.parse(removed).components[component].riders).toEqual([
    riders[0],
    {},
    riders[0],
    { spawn_event: 'exit' }
  ])
  expect(graph.wireCount).toBe(3)
  const fresh = open(removed)
  fresh.flow.setTriggers(slots)
  expect(fresh.graph.wireCount).toBe(graph.wireCount)
  flow.setTriggers(new Map())
  expect(graph.wireCount).toBe(0)
})

it('separates another rider entity’s event from a local event of the same name', () => {
  const { flow, graph, actions, apply, pin, nodeAt } = open(
    JSON.stringify({
      description: { identifier: 'demo:local' },
      component_groups: {
        group: {
          'minecraft:addrider': { entity_type: 'demo:other', spawn_event: 'init' }
        }
      },
      components: { 'minecraft:addrider': { entity_type: 'demo:local', spawn_event: 'init' } },
      events: { init: {} }
    })
  )
  flow.setTriggers(eventSlots([{ path: ['minecraft:addrider', 'spawn_event'], titles: [] }]))
  const node = nodeAt('/component_groups/group/minecraft:addrider')
  expect(graph.wireCount).toBe(2)
  expect(graph.firstWire[rightPin(pin(node, 2))]).not.toBe(NONE)
  const after = JSON.parse(apply(actions.rename(flow.cardOf('init', false), 'started')))
  expect(after.component_groups.group['minecraft:addrider'].spawn_event).toBe('init')
  expect(after.components['minecraft:addrider'].spawn_event).toBe('started')
})

it('rejects local connections from foreign rider slots, including after disconnect', () => {
  const component = 'minecraft:addrider'
  const { flow, graph, actions, apply, pin, nodeAt } = open(
    JSON.stringify({
      description: { identifier: 'demo:local' },
      components: { [component]: { entity_type: 'demo:other', spawn_event: 'init' } },
      events: { start: {} }
    })
  )
  const slots = eventSlots([{ path: [component, 'spawn_event'], titles: [] }])
  flow.setTriggers(slots)
  const rider = nodeAt('/components/' + component)
  const from = rightPin(pin(rider, 2))
  const wire = graph.firstWire[from]!
  const to = leftPin(pin('start'))
  const question: Question = { node: rider, kind: 'slot', event: 'start', creates: {} }
  const spawn = slots.get(component)![0]!
  const answer = () => actions.answer(question, rider, spawn)
  const frame = graph.parent[rider]!
  expect(
    actions.answerWithNew({ ...question, node: frame }, 'minecraft:admire_item', spawn, {
      spawn_entity: 'demo:other'
    })
  ).toBeNull()
  expect(actions.canConnect(from, to)).toBe(false)
  expect(actions.connect(from, to)).toBeNull()
  expect(actions.redirect(wire, to)).toBeNull()
  expect(actions.rewire(wire, from, to)).toBeNull()
  expect(answer()).toBeNull()
  expect(JSON.parse(apply(actions.disconnect(wire))).components[component]).toEqual({
    entity_type: 'demo:other'
  })
  expect(answer()).toBeNull()
})

it('remaps only local schema slots in copied groups and individual components', () => {
  const admire = 'minecraft:admire_item'
  const rider = 'minecraft:addrider'
  const local = { entity_type: 'demo:local', spawn_event: 'init' }
  const foreign = { entity_type: 'demo:other', spawn_event: 'init' }
  const group = {
    [admire]: { spawn_event: 'init', unrelated: { spawn_event: 'init' } },
    [rider]: { riders: [local, foreign] },
    timer: { event: 'init', target: 'other' }
  }
  const { flow, actions, apply, nodeAt } = open(
    JSON.stringify({
      description: { identifier: 'demo:local' },
      component_groups: { group, empty: {} },
      components: { [rider]: { riders: local } },
      events: { init: {} }
    })
  )
  flow.setTriggers(
    eventSlots([
      { path: [admire, 'spawn_event'], titles: [] },
      { path: [rider, 'riders', '*', 'spawn_event'], titles: [] }
    ])
  )
  const clip = actions.copy([
    flow.cardOf('group', true),
    flow.cardOf('init', false),
    nodeAt('/components/' + rider)
  ])!
  const pasted = JSON.parse(apply(actions.paste(clip, flow.cardOf('empty', true))))
  const changed = { ...local, spawn_event: 'init_2' }
  expect(pasted.events.init_2).toEqual({})
  expect(pasted.component_groups.group_2).toEqual({
    ...group,
    [admire]: { ...group[admire], spawn_event: 'init_2' },
    [rider]: { riders: [changed, foreign] }
  })
  expect(pasted.component_groups.empty[rider]).toEqual({ riders: changed })
  expect(clip.component_groups!.group).toEqual(group)
})

it('accepts membership-only trigger catalogs and clears previously projected scalar wires', () => {
  const component = 'minecraft:admire_item'
  const { flow, graph, nodeAt, pin } = open(
    JSON.stringify({
      components: { [component]: { spawn_event: 'init' } },
      events: { init: {} }
    })
  )
  const header = rightPin(pin(nodeAt('/components/' + component)))
  flow.setTriggers(eventSlots([{ path: [component, 'spawn_event'], titles: [] }]))
  expect(graph.wireCount).toBe(1)
  flow.setTriggers(new Set([component]))
  expect(graph.wireCount).toBe(0)
  expect(graph.pinType(header)).not.toBe(0)
  flow.setTriggers({ has: () => false })
  expect(graph.pinType(header)).toBe(0)
})
