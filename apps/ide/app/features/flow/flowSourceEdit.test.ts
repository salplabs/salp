import { describe, expect, it } from 'vitest'
import {
  appendFlowEventFilter,
  appendFlowFilter,
  appendFlowEvent,
  appendFlowEventGroupReference,
  appendFlowEventResponse,
  appendFlowEventResponseStep,
  appendFlowResponseToTarget,
  changeFlowGroupReferenceOperation,
  copyFlowResponseToTarget,
  setFlowEdgeWeight,
  connectFlowEventResponse,
  connectFlowGroupResponse,
  detachFlowResponse,
  disconnectFlowEventResponse,
  removeFlowGroupReference,
  renameFlowComponentGroup,
  renameFlowEvent,
  reparentFlowComponent
} from './flowSourceEdit'

describe('reparentFlowComponent', () => {
  it('adds a new custom event and rejects duplicate names', () => {
    const source = `{
  "minecraft:entity": {
    "components": {}
  }
}`
    const next = appendFlowEvent(source, '/minecraft:entity', 'demo:started')!
    expect(JSON.parse(next)['minecraft:entity'].events).toEqual({ 'demo:started': {} })
    expect(appendFlowEvent(next, '/minecraft:entity', 'demo:started')).toBeNull()
  })

  it('moves a component between named groups without reserializing the document', () => {
    const source =
      '{\n  // Keep entity formatting\n  "minecraft:entity": {\n    "component_groups": {\n      "demo:adult": { "minecraft:health": { "value": 20 } },\n      "demo:child": {}\n    }\n  }\n}\n'
    const moved = reparentFlowComponent(
      source,
      '/minecraft:entity/component_groups/demo:adult/minecraft:health',
      '/minecraft:entity/component_groups/demo:child',
      false,
      '/minecraft:entity',
      'minecraft:health',
      { value: 20 }
    )
    expect(moved?.source).toContain('// Keep entity formatting')
    const json = moved!.source.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '')
    expect(JSON.parse(json)['minecraft:entity'].component_groups['demo:adult']).toEqual({})
    expect(JSON.parse(json)['minecraft:entity'].component_groups['demo:child']).toEqual({
      'minecraft:health': { value: 20 }
    })
    expect(moved?.pointer).toBe('/minecraft:entity/component_groups/demo:child/minecraft:health')
  })

  it.each([
    { target: '/minecraft:entity/component_groups/demo:child', isRoot: false },
    { target: '/minecraft:entity/components', isRoot: true }
  ])('rejects a move that would overwrite a component in $target', ({ target, isRoot }) => {
    const source = JSON.stringify({
      'minecraft:entity': {
        components: { 'minecraft:health': null },
        component_groups: {
          'demo:adult': { 'minecraft:health': { value: 20 } },
          'demo:child': { 'minecraft:health': { value: 5 } }
        }
      }
    })

    expect(
      reparentFlowComponent(
        source,
        '/minecraft:entity/component_groups/demo:adult/minecraft:health',
        target,
        isRoot,
        '/minecraft:entity',
        'minecraft:health',
        { value: 20 }
      )
    ).toBeNull()
  })

  it('builds event group, sequence, randomize, and command responses incrementally', () => {
    const source = `{
  "minecraft:entity": {
    "component_groups": { "demo:adult": {} },
    "events": { "demo:grow": {} }
  }
}
`
    const eventPointer = '/minecraft:entity/events/demo:grow'
    const withGroup = appendFlowEventGroupReference(source, eventPointer, 'demo:adult')!
    const withSequence = appendFlowEventResponse(withGroup, eventPointer, 'sequence', [{}])!
    const sequencePointer = `${eventPointer}/sequence`
    const withStep = appendFlowEventResponseStep(withSequence, sequencePointer, {
      trigger: 'demo:next'
    })!
    const withRandomize = appendFlowEventResponse(withStep, eventPointer, 'randomize', [{}])!
    const withCommand = appendFlowEventResponse(withRandomize, eventPointer, 'queue_command', {
      command: ['say hi']
    })!
    const json = JSON.parse(withCommand)

    expect(json['minecraft:entity'].events['demo:grow']).toEqual({
      add: { component_groups: ['demo:adult'] },
      sequence: [{}, { trigger: 'demo:next' }],
      randomize: [{}],
      queue_command: { command: ['say hi'] }
    })
  })

  it('appends a group to an existing add response without rewriting it', () => {
    const source =
      '{ "minecraft:entity": { "events": { "demo:grow": { "add": { "component_groups": ["demo:adult"] } } } } }'
    const next = appendFlowEventGroupReference(
      source,
      '/minecraft:entity/events/demo:grow',
      'demo:child'
    )!
    expect(JSON.parse(next)['minecraft:entity'].events['demo:grow'].add.component_groups).toEqual([
      'demo:adult',
      'demo:child'
    ])
  })

  it('adds group removals and connects object or string event responses', () => {
    const source = `{
  "minecraft:entity": {
    "components": { "minecraft:ageable": { "grow_up": {} }, "minecraft:custom": { "on_event": "demo:old" } },
    "events": { "demo:grow": {} }
  }
}
`
    const withRemoval = appendFlowEventGroupReference(
      source,
      '/minecraft:entity/events/demo:grow',
      'demo:child',
      'remove'
    )!
    const withObjectConnection = connectFlowEventResponse(
      withRemoval,
      '/minecraft:entity/components/minecraft:ageable/grow_up',
      'demo:grow'
    )!
    const withStringConnection = connectFlowEventResponse(
      withObjectConnection,
      '/minecraft:entity/components/minecraft:custom/on_event',
      'demo:grow'
    )!
    const json = JSON.parse(withStringConnection)
    expect(json['minecraft:entity'].events['demo:grow'].remove.component_groups).toEqual([
      'demo:child'
    ])
    expect(json['minecraft:entity'].components['minecraft:ageable'].grow_up.event).toBe('demo:grow')
    expect(json['minecraft:entity'].components['minecraft:custom'].on_event).toBe('demo:grow')
  })

  it('disconnects object and string event responses without removing their component', () => {
    const source =
      '{ "events": { "demo:one": { "add": ["demo:group"] } }, "components": { "minecraft:timer": { "looping": { "event": "demo:one" } }, "minecraft:home": "demo:one" } }'
    expect(disconnectFlowEventResponse(source, '/components/minecraft:timer/looping')).toContain(
      '"looping": {'
    )
    expect(disconnectFlowEventResponse(source, '/components/minecraft:home')).toContain(
      '"minecraft:home": ""'
    )
  })

  it('connects an empty event or sequence group port without adding a response node', () => {
    const source = `{
  "minecraft:entity": {
    "component_groups": { "demo:adult": {} },
    "events": { "demo:grow": { "sequence": [] } }
  }
}`
    const event = connectFlowGroupResponse(
      source,
      '/minecraft:entity/events/demo:grow',
      'add',
      'demo:adult',
      'event'
    )!
    const sequence = connectFlowGroupResponse(
      event,
      '/minecraft:entity/events/demo:grow/sequence',
      'remove',
      'demo:adult',
      'sequence'
    )!
    const json = JSON.parse(sequence)
    expect(json['minecraft:entity'].events['demo:grow']).toEqual({
      sequence: [{ remove: { component_groups: ['demo:adult'] } }],
      add: { component_groups: ['demo:adult'] }
    })
  })

  it('materializes an unattached response at event and sequence inputs', () => {
    const source =
      '{ "minecraft:entity": { "events": { "demo:go": { "sequence": [], "randomize": [] } } } }'
    const event = appendFlowResponseToTarget(
      source,
      '/minecraft:entity/events/demo:go',
      'event',
      'queue_command',
      { command: ['say hi'] }
    )!
    const sequence = appendFlowResponseToTarget(
      event,
      '/minecraft:entity/events/demo:go/sequence',
      'sequence',
      'trigger',
      { event: 'demo:done' }
    )!
    const randomize = appendFlowResponseToTarget(
      sequence,
      '/minecraft:entity/events/demo:go/randomize',
      'randomize',
      'queue_command',
      { command: ['say later'] }
    )!
    const json = JSON.parse(randomize)
    expect(json['minecraft:entity'].events['demo:go'].queue_command).toEqual({
      command: ['say hi']
    })
    expect(json['minecraft:entity'].events['demo:go'].sequence).toEqual([
      { trigger: { event: 'demo:done' } }
    ])
    expect(json['minecraft:entity'].events['demo:go'].randomize).toEqual([
      { queue_command: { command: ['say later'] } }
    ])
  })

  it('materializes a trigger draft with the event it was connected to', () => {
    const source = '{ "minecraft:entity": { "events": { "demo:go": {} } } }'
    const next = appendFlowResponseToTarget(
      source,
      '/minecraft:entity/events/demo:go',
      'event',
      'trigger',
      { event: '' },
      'demo:go'
    )!

    expect(JSON.parse(next)['minecraft:entity'].events['demo:go'].trigger).toEqual({
      event: 'demo:go'
    })
  })

  it('does not duplicate an event response when it is already materialized', () => {
    const source = '{ "events": { "demo:go": { "queue_command": { "command": ["say hi"] } } } }'
    expect(
      appendFlowResponseToTarget(source, '/events/demo:go', 'event', 'queue_command', {
        command: ['say again']
      })
    ).toBeNull()
  })

  it('detaches a direct response into a draft value without deleting the event', () => {
    const source = '{ "events": { "demo:go": { "queue_command": { "command": ["say hi"] } } } }'
    const detached = detachFlowResponse(source, '/events/demo:go/queue_command')
    expect(detached?.name).toBe('queue_command')
    expect(detached?.value).toEqual({ command: ['say hi'] })
    expect(JSON.parse(detached!.source).events['demo:go']).toEqual({})
  })

  it('detaches one sequence response while preserving sibling actions and removing empty steps', () => {
    const source =
      '{ "events": { "demo:go": { "sequence": [{ "add": { "component_groups": ["demo:a"] }, "queue_command": { "command": ["say hi"] } }, { "queue_command": { "command": ["say later"] } }] } } }'
    const first = detachFlowResponse(source, '/events/demo:go/sequence/0/queue_command')!
    expect(JSON.parse(first.source).events['demo:go'].sequence).toEqual([
      { add: { component_groups: ['demo:a'] } },
      { queue_command: { command: ['say later'] } }
    ])
    const second = detachFlowResponse(first.source, '/events/demo:go/sequence/0/add')!
    expect(JSON.parse(second.source).events['demo:go'].sequence).toEqual([
      { queue_command: { command: ['say later'] } }
    ])
  })

  it('deletes and changes the operation of a group connection in place', () => {
    const source = `{
  "minecraft:entity": {
    "events": {
      "demo:go": { "add": { "component_groups": ["demo:ready", "demo:other"] } }
    }
  }
}`
    const pointer = '/minecraft:entity/events/demo:go/add'
    const removed = removeFlowGroupReference(source, pointer, 'demo:ready')
    expect(removed).not.toBeNull()
    expect(JSON.parse(removed!)['minecraft:entity'].events['demo:go'].add.component_groups).toEqual(
      ['demo:other']
    )
    const changed = changeFlowGroupReferenceOperation(source, pointer, 'demo:ready', 'remove')
    expect(changed).not.toBeNull()
    const changedJson = JSON.parse(changed!)
    expect(changedJson['minecraft:entity'].events['demo:go'].add.component_groups).toEqual([
      'demo:other'
    ])
    expect(changedJson['minecraft:entity'].events['demo:go'].remove.component_groups).toEqual([
      'demo:ready'
    ])
  })

  it('removes an empty old operation when moving its only group reference', () => {
    const source =
      '{ "minecraft:entity": { "events": { "demo:go": { "add": { "component_groups": ["demo:ready"] } } } } }'
    const changed = changeFlowGroupReferenceOperation(
      source,
      '/minecraft:entity/events/demo:go/add',
      'demo:ready',
      'remove'
    )!
    const event = JSON.parse(changed)['minecraft:entity'].events['demo:go']

    expect(event).toEqual({ remove: { component_groups: ['demo:ready'] } })
  })
})

describe('renameFlowEvent', () => {
  it('preserves incoming string, object, and self references without changing unrelated JSONC', () => {
    const source = `{
  // Keep this comment and the compact component formatting.
  "components": { "timer": { "event": "demo:go", "target": "self" }, "callback": "demo:go" },
  "events": {
    "demo:go": { "sequence": [{ "trigger": { "event": "demo:go" } }] },
    "demo:other": { "trigger": "demo:elsewhere" }
  },
  "description": "demo:go"
}
`
    const next = renameFlowEvent(source, '/events/demo:go', ' demo:ready ', [
      '/components/timer',
      '/components/callback',
      '/events/demo:go/sequence/0/trigger',
      '/components/timer',
      '/events/demo:other/trigger'
    ])

    expect(next).toBe(
      source
        .replace('"event": "demo:go", "target"', '"event": "demo:ready", "target"')
        .replace('"callback": "demo:go"', '"callback": "demo:ready"')
        .replace('"demo:go": {', '"demo:ready": {')
        .replace('"event": "demo:go"', '"event": "demo:ready"')
    )
  })

  it('renames escaped JSON pointer segments and their connections', () => {
    const source = '{ "events": { "demo:go/~": {} }, "trigger": { "event": "demo:go/~" } }'
    const next = renameFlowEvent(source, '/events/demo:go~1~0', 'demo:ready/~', ['/trigger'])

    expect(JSON.parse(next!)).toEqual({
      events: { 'demo:ready/~': {} },
      trigger: { event: 'demo:ready/~' }
    })
  })

  it.each(['demo:existing', ' demo:existing ', 'demo:go', '   '])(
    'rejects duplicate, unchanged, or empty names: %j',
    name => {
      const source = '{ "events": { "demo:go": {}, "demo:existing": null }, "trigger": "demo:go" }'

      expect(renameFlowEvent(source, '/events/demo:go', name, ['/trigger'])).toBeNull()
    }
  )
})

describe('renameFlowComponentGroup', () => {
  it('preserves add/remove connections, comments, and formatting across response shapes', () => {
    const source = `{
  "component_groups": {
    // Adult tuning must retain its formatting.
    "demo:adult": { "minecraft:health": { "value": 20 } },
    "demo:child": {}
  },
  "events": {
    "demo:grow": { "add": { "component_groups": ["demo:adult", "demo:child", "demo:adult"] } },
    "demo:reset": { "remove": ["demo:adult", "demo:child"] },
    "demo:legacy": { "add": { "groups": "demo:adult" } },
    "demo:nested": { "sequence": [{ "remove": { "component_groups": ["demo:adult"] } }] }
  },
  "description": "demo:adult"
}
`
    const next = renameFlowComponentGroup(source, '/component_groups/demo:adult', ' demo:grown ', [
      '/events/demo:grow/add',
      '/events/demo:reset/remove',
      '/events/demo:legacy/add',
      '/events/demo:nested/sequence/0/remove',
      '/events/demo:grow/add'
    ])

    expect(next).toBe(
      source
        .replaceAll('"demo:adult"', '"demo:grown"')
        .replace('"description": "demo:grown"', '"description": "demo:adult"')
    )
  })

  it('renames escaped group names without changing a similarly named group reference', () => {
    const source =
      '{ "component_groups": { "demo:adult/~": {}, "demo:adult/~more": {} }, "add": { "component_groups": ["demo:adult/~", "demo:adult/~more"] } }'
    const next = renameFlowComponentGroup(
      source,
      '/component_groups/demo:adult~1~0',
      'demo:grown/~',
      ['/add']
    )

    expect(JSON.parse(next!)).toEqual({
      component_groups: { 'demo:grown/~': {}, 'demo:adult/~more': {} },
      add: { component_groups: ['demo:grown/~', 'demo:adult/~more'] }
    })
  })

  it.each(['demo:existing', ' demo:existing ', 'demo:adult', '   '])(
    'rejects duplicate, unchanged, or empty names: %j',
    name => {
      const source =
        '{ "component_groups": { "demo:adult": {}, "demo:existing": {} }, "add": ["demo:adult"] }'

      expect(
        renameFlowComponentGroup(source, '/component_groups/demo:adult', name, ['/add'])
      ).toBeNull()
    }
  )
})

describe('response branches', () => {
  it.each(['sequence', 'randomize'] as const)(
    'preserves %s steps when changing their sole group action',
    container => {
      const steps = [
        { weight: 2, add: { component_groups: ['adult'] } },
        { weight: 3, trigger: 'next' }
      ]
      const source = JSON.stringify({ events: { go: { [container]: steps } } })
      const next = changeFlowGroupReferenceOperation(
        source,
        `/events/go/${container}/0/add`,
        'adult',
        'remove'
      )!

      expect(JSON.parse(next).events.go[container]).toEqual([
        { weight: 2, remove: { component_groups: ['adult'] } },
        steps[1]
      ])
    }
  )

  it('changes the final weighted branch operation without removing the branch', () => {
    const source = JSON.stringify({
      events: { go: { randomize: [{ weight: 2, remove: { component_groups: ['adult'] } }] } }
    })
    const next = changeFlowGroupReferenceOperation(
      source,
      '/events/go/randomize/0/remove',
      'adult',
      'add'
    )!

    expect(JSON.parse(next).events.go.randomize).toEqual([
      { weight: 2, add: { component_groups: ['adult'] } }
    ])
  })

  it('edits a shared branch weight while preserving its actions and comments', () => {
    const source =
      '{ "events": { "go": { "randomize": [{ /* branch */ "weight": 2, "trigger": "go", "add": { "component_groups": ["adult"] } }] } } }'
    const next = setFlowEdgeWeight(source, '/events/go/randomize/0', 5)!
    expect(next).toContain('/* branch */')
    expect(JSON.parse(next.replace('/* branch */', '')).events.go.randomize[0]).toEqual({
      weight: 5,
      trigger: 'go',
      add: { component_groups: ['adult'] }
    })
    expect(setFlowEdgeWeight(source, '/events/go/randomize/0', -1)).toBeNull()
    expect(setFlowEdgeWeight(source, '/events/go/randomize/0', NaN)).toBeNull()
  })

  it('copies responses into multiple hubs and rejects recursive containers', () => {
    const source =
      '{ "events": { "go": { "queue_command": { "command": ["say hi"] }, "sequence": [], "randomize": [] } } }'
    const sequence = copyFlowResponseToTarget(
      source,
      '/events/go/queue_command',
      '/events/go/sequence',
      'sequence'
    )!
    const randomize = copyFlowResponseToTarget(
      sequence,
      '/events/go/queue_command',
      '/events/go/randomize',
      'randomize'
    )!
    const event = JSON.parse(randomize).events.go
    expect(event.sequence).toEqual([{ queue_command: event.queue_command }])
    expect(event.randomize).toEqual(event.sequence)
    expect(
      copyFlowResponseToTarget(source, '/events/go/sequence', '/events/go/sequence', 'sequence')
    ).toBeNull()
  })

  it('removes a weighted branch after detaching its final action', () => {
    const source =
      '{ "events": { "go": { "randomize": [{ "weight": 2, "queue_command": { "command": ["say hi"] } }, { "weight": 3, "trigger": "go" }] } } }'
    const next = detachFlowResponse(source, '/events/go/randomize/0/queue_command')!
    expect(JSON.parse(next.source).events.go.randomize).toEqual([{ weight: 3, trigger: 'go' }])
  })

  it('removes a weighted group branch after disconnecting its final group', () => {
    const source =
      '{ "events": { "go": { "randomize": [{ "weight": 2, "add": { "component_groups": ["adult"] } }] } } }'
    const next = removeFlowGroupReference(source, '/events/go/randomize/0/add', 'adult')!
    expect(JSON.parse(next).events.go.randomize).toEqual([])
  })
})

it('attaches filters to an existing response step without replacing its actions or weight', () => {
  const source = '{ "events": { "go": { "randomize": [{ "weight": 3, "trigger": "go" }] } } }'
  const condition = { test: 'is_baby', value: true }
  const next = appendFlowFilter(source, '/events/go/randomize/0/filters', condition)!
  expect(JSON.parse(next).events.go.randomize).toEqual([
    { weight: 3, trigger: 'go', filters: condition }
  ])
  expect(appendFlowFilter(next, '/events/go/randomize/0/filters', { test: 'other' })).toBeNull()
})

describe('inline event condition edits', () => {
  it('preserves event references and sibling fields when inserting a condition', () => {
    const source =
      '{ /* keep */ "components": { "sensor": { "on_damage": { "event": "hit", "target": "other" } } } }'
    const condition = { test: 'is_baby', value: true }
    const next = appendFlowEventFilter(
      source,
      '/components/sensor/on_damage',
      '/components/sensor/on_damage/filters',
      condition
    )!
    expect(next).toContain('/* keep */')
    expect(JSON.parse(next.replace('/* keep */', '')).components.sensor.on_damage).toEqual({
      event: 'hit',
      target: 'other',
      filters: condition
    })
    expect(
      appendFlowEventFilter(
        next,
        '/components/sensor/on_damage',
        '/components/sensor/on_damage/filters',
        {}
      )
    ).toBeNull()
  })

  it('keeps shorthand triggers intact when the condition belongs to the entire step', () => {
    const source =
      '{ "events": { "go": { "sequence": [{ "trigger": "hit", "queue_command": { "command": ["say hi"] } }] } } }'
    const next = appendFlowEventFilter(
      source,
      '/events/go/sequence/0/trigger',
      '/events/go/sequence/0/filters',
      { test: 'is_baby', value: true }
    )!
    expect(JSON.parse(next).events.go.sequence[0]).toEqual({
      trigger: 'hit',
      queue_command: { command: ['say hi'] },
      filters: { test: 'is_baby', value: true }
    })
  })
})

it('refuses to create a second events property alongside a malformed one', () => {
  expect(
    appendFlowEvent('{"minecraft:entity":{"events":null}}', '/minecraft:entity', 'test')
  ).toBeNull()
})

it('keeps numeric event names after detaching the last response', () => {
  const source = '{"events":{"1":{"trigger":"demo:x"}}}'
  const detached = detachFlowResponse(source, '/events/1/trigger')!
  expect(JSON.parse(detached.source)).toEqual({ events: { '1': {} } })
})

it('keeps numeric event names after removing the last group', () => {
  const source = '{"events":{"1":{"add":{"component_groups":["adult"]}}}}'
  expect(JSON.parse(removeFlowGroupReference(source, '/events/1/add', 'adult')!)).toEqual({
    events: { '1': {} }
  })
})

it.each([
  { add: ['adult'] },
  { add: 'adult' },
  { add: { component_groups: 'adult' } },
  { add: { groups: 'adult' } }
])('removes a weighted branch after disconnecting its last group in $add', ({ add }) => {
  const sibling = { weight: 3, trigger: 'stay' }
  const source = JSON.stringify({ randomize: [{ weight: 2, add }, sibling] })
  expect(JSON.parse(removeFlowGroupReference(source, '/randomize/0/add', 'adult')!)).toEqual({
    randomize: [sibling]
  })
})
