import { beforeEach, describe, expect, it } from 'vitest'
import {
  createFlowGroupClipboardPayload,
  getFlowClipboard,
  pasteFlowClipboard,
  setFlowClipboard
} from './flowClipboard'

describe('flow clipboard', () => {
  beforeEach(() => setFlowClipboard(null))

  it('pastes a component group into another entity with a collision-safe name', () => {
    const source = '{ "minecraft:entity": { "component_groups": { "combat": {} } } }'
    const payload = createFlowGroupClipboardPayload(
      {
        id: 'group:/component_groups/combat',
        label: 'Group · combat',
        pointer: '/component_groups/combat',
        nodeIds: [],
        x: 0,
        y: 0
      },
      { 'minecraft:health': { value: 20 } }
    )!
    setFlowClipboard(payload)
    const pasted = pasteFlowClipboard(source, '/minecraft:entity', getFlowClipboard()!, {
      kind: 'root'
    })!
    const json = JSON.parse(pasted.source)

    expect(pasted.name).toBe('combat_copy')
    expect(json['minecraft:entity'].component_groups.combat_copy).toEqual({
      'minecraft:health': { value: 20 }
    })
    expect(pasted.pointer).toBe('/minecraft:entity/component_groups/combat_copy')
  })

  it('pastes components into the selected group and response steps into arrays', () => {
    const source = `{
  "minecraft:entity": {
    "components": {},
    "component_groups": { "combat": {} },
    "events": { "demo:go": { "sequence": [] } }
  }
}`
    const component = {
      format: 'salp-flow' as const,
      kind: 'node' as const,
      nodeKind: 'component' as const,
      name: 'minecraft:health',
      value: { value: 20 }
    }
    const withComponent = pasteFlowClipboard(source, '/minecraft:entity', component, {
      kind: 'group',
      pointer: '/minecraft:entity/component_groups/combat'
    })!
    const response = {
      format: 'salp-flow' as const,
      kind: 'node' as const,
      nodeKind: 'response' as const,
      name: 'queue_command',
      value: { command: ['say hi'] }
    }
    const pasted = pasteFlowClipboard(withComponent.source, '/minecraft:entity', response, {
      kind: 'sequence',
      pointer: '/minecraft:entity/events/demo:go/sequence'
    })!
    const json = JSON.parse(pasted.source)

    expect(json['minecraft:entity'].component_groups.combat['minecraft:health']).toEqual({
      value: 20
    })
    expect(withComponent.name).toBe('minecraft:health')
    expect(withComponent.pointer).toBe('/minecraft:entity/component_groups/combat/minecraft:health')
    expect(json['minecraft:entity'].events['demo:go'].sequence).toEqual([
      { queue_command: { command: ['say hi'] } }
    ])
    expect(pasted.pointer).toBe('/minecraft:entity/events/demo:go/sequence/0/queue_command')
  })

  it.each([
    { target: { kind: 'root' as const }, value: { value: 5 } },
    { target: { kind: 'root' as const }, value: null },
    {
      target: { kind: 'group' as const, pointer: '/minecraft:entity/component_groups/combat' },
      value: { value: 5 }
    },
    {
      target: { kind: 'group' as const, pointer: '/minecraft:entity/component_groups/combat' },
      value: null
    }
  ])(
    'rejects a component collision instead of inventing an identifier: $target.kind, $value',
    ({ target, value }) => {
      const source = JSON.stringify({
        'minecraft:entity': {
          components: { 'minecraft:health': value },
          component_groups: { combat: { 'minecraft:health': value } }
        }
      })
      const payload = {
        format: 'salp-flow' as const,
        kind: 'node' as const,
        nodeKind: 'component' as const,
        name: 'minecraft:health',
        value: { value: 20 }
      }

      expect(pasteFlowClipboard(source, '/minecraft:entity', payload, target)).toBeNull()
    }
  )

  it.each([undefined, null, [], 'invalid', 0, false])(
    'rejects an explicit missing or non-object group: %j',
    group => {
      const source = JSON.stringify({
        'minecraft:entity': {
          components: { 'minecraft:movement': { value: 0.1 } },
          component_groups: { combat: group }
        }
      })
      const payload = {
        format: 'salp-flow' as const,
        kind: 'node' as const,
        nodeKind: 'component' as const,
        name: 'minecraft:health',
        value: { value: 20 }
      }

      expect(
        pasteFlowClipboard(source, '/minecraft:entity', payload, {
          kind: 'group',
          pointer: '/minecraft:entity/component_groups/combat'
        })
      ).toBeNull()
    }
  )

  it.each(['', '/minecraft:entity'])(
    'creates a missing root components object at %j with the exact identifier',
    rootPointer => {
      const source = rootPointer ? '{ "minecraft:entity": {} }' : '{}'
      const payload = {
        format: 'salp-flow' as const,
        kind: 'node' as const,
        nodeKind: 'component' as const,
        name: 'custom:component/~variant',
        value: { enabled: true }
      }
      const pasted = pasteFlowClipboard(source, rootPointer, payload)!
      const json = JSON.parse(pasted.source)
      const root = rootPointer ? json['minecraft:entity'] : json

      expect(root.components).toEqual({ 'custom:component/~variant': { enabled: true } })
      expect(pasted.name).toBe('custom:component/~variant')
      expect(pasted.pointer).toBe(`${rootPointer}/components/custom:component~1~0variant`)
    }
  )

  it('rejects a malformed root components container without adding a duplicate property', () => {
    const source = '{ "minecraft:entity": { "components": null } }'
    const payload = {
      format: 'salp-flow' as const,
      kind: 'node' as const,
      nodeKind: 'component' as const,
      name: 'minecraft:health',
      value: { value: 20 }
    }

    expect(pasteFlowClipboard(source, '/minecraft:entity', payload)).toBeNull()
  })

  it('continues generating unique names for user-defined events', () => {
    const source = '{ "events": { "demo:go": {} } }'
    const payload = {
      format: 'salp-flow' as const,
      kind: 'node' as const,
      nodeKind: 'event' as const,
      name: 'demo:go',
      value: { trigger: 'demo:done' }
    }
    const pasted = pasteFlowClipboard(source, '', payload)!

    expect(pasted.name).toBe('demo:go_copy')
    expect(JSON.parse(pasted.source).events).toEqual({
      'demo:go': {},
      'demo:go_copy': { trigger: 'demo:done' }
    })
  })

  it('rejects visual groups', () => {
    expect(
      createFlowGroupClipboardPayload(
        {
          id: 'visual:navigation',
          label: 'Navigation components',
          pointer: 'visual:navigation',
          nodeIds: [],
          x: 0,
          y: 0,
          visualOnly: true
        },
        {}
      )
    ).toBeNull()
  })

  it('does not invent invalid response keys when an event already has the response', () => {
    const source =
      '{ "minecraft:entity": { "events": { "demo:go": { "queue_command": { "command": ["say old"] } } } } }'
    const payload = {
      format: 'salp-flow' as const,
      kind: 'node' as const,
      nodeKind: 'response' as const,
      name: 'queue_command',
      value: { command: ['say new'] }
    }
    expect(
      pasteFlowClipboard(source, '/minecraft:entity', payload, {
        kind: 'event',
        pointer: '/minecraft:entity/events/demo:go'
      })
    ).toBeNull()
  })
})

it.each([
  { container: 'events', kind: 'node', nodeKind: 'event' },
  { container: 'component_groups', kind: 'group', nodeKind: 'group' }
] as const)(
  'rejects paste into a malformed $container container',
  ({ container, kind, nodeKind }) => {
    const source = JSON.stringify({ 'minecraft:entity': { [container]: null } })
    expect(
      pasteFlowClipboard(source, '/minecraft:entity', {
        format: 'salp-flow',
        kind,
        nodeKind,
        name: 'adult',
        value: {}
      })
    ).toBeNull()
  }
)
