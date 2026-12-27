import { describe, expect, it } from 'vitest'
import type { JsonEditorModel, JsonEditorProperty } from '@salpland/ide-runtime/protocol'
import { flowEventPortDefinitions } from './flowEventPorts'
import { property as flowProperty } from '../../../test/flowProperty'

function property(name: string, options: Partial<JsonEditorProperty> = {}): JsonEditorProperty {
  return flowProperty({ name, dynamic: null, ...options })
}

function model(properties: JsonEditorProperty[]): JsonEditorModel {
  return {
    fileType: 'entity',
    pointer: '',
    properties,
    allowsDynamicProperties: false,
    dynamicProperties: null,
    valid: true,
    diagnostics: []
  }
}

const EVENT = { kind: 'entity', key: 'event', scope: 'document' }
const definition = (name: string, title: string) =>
  property(name, { title, properties: [property('event', { reference: EVENT })] })

describe('Flow schema event ports', () => {
  it('finds nested array event responses from schema references, not names', () => {
    const trigger = definition('on_damage', 'Event: On Damage')
    const sound = property('on_damage_sound_event', {
      title: 'On Damage Sound Event',
      reference: { kind: 'resource', key: 'sound', scope: 'project' }
    })
    const schema = model([
      property('triggers', { items: property('[]', { properties: [trigger, sound] }) })
    ])
    const ports = flowEventPortDefinitions(
      schema,
      { triggers: [{ on_damage: { event: 'demo:hit' }, on_damage_sound_event: 'hurt' }] },
      '/minecraft:entity/components/minecraft:damage_sensor'
    )

    expect(ports).toEqual([
      {
        pointer: '/minecraft:entity/components/minecraft:damage_sensor/triggers/0/on_damage',
        label: 'Event: On Damage',
        kind: 'event-response'
      }
    ])
  })

  it('recognizes properties that are event identifiers themselves', () => {
    const schema = model([property('event_trigger', { title: 'Event trigger', reference: EVENT })])
    expect(
      flowEventPortDefinitions(schema, { event_trigger: 'demo:next' }, '/component')
    ).toMatchObject([{ pointer: '/component/event_trigger', kind: 'event-response' }])
  })

  it('deduplicates event responses exposed by both array schema shapes', () => {
    const trigger = definition('on_damage', 'Event: On Damage')
    const item = property('[]', { properties: [trigger] })
    const schema = model([property('triggers', { properties: [trigger], items: item })])

    expect(
      flowEventPortDefinitions(
        schema,
        { triggers: [{ on_damage: { event: 'demo:hit' } }] },
        '/component'
      )
    ).toEqual([
      {
        pointer: '/component/triggers/0/on_damage',
        label: 'Event: On Damage',
        kind: 'event-response'
      }
    ])
  })
})

it('finds existing and absent filter slots in nested component event definitions', () => {
  const schema = model([
    property('triggers', {
      items: property('[]', {
        properties: [property('on_damage', { properties: [property('filters')] })]
      })
    })
  ])
  const ports = flowEventPortDefinitions(
    schema,
    {
      triggers: [
        { on_damage: { event: 'hit' } },
        { on_damage: { filters: { test: 'is_baby', value: true } } }
      ]
    },
    '/component'
  )
  expect(ports).toEqual([
    { pointer: '/component/triggers/0/on_damage/filters', label: 'filters', kind: 'filter' },
    { pointer: '/component/triggers/1/on_damage/filters', label: 'filters', kind: 'filter' }
  ])
})
