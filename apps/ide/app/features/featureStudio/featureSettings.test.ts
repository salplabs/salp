import { describe, expect, it } from 'vitest'
import {
  applyFeatureSettings,
  mergeFeatureSettings,
  scanFeatureSettings,
  validateFeatureSettings
} from './featureSettings'

const entity = `{
  // A pig
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "minecraft:pig", "is_spawnable": true },
    "component_groups": {
      "minecraft:pig_baby": { "minecraft:movement": { "value": 0.35 } },
      "minecraft:pig_saddled": { "minecraft:health": { "value": "nope" } }
    },
    "components": {
      "minecraft:health": { "value": 10, "max": 10 },
      "minecraft:movement": { "value": 0.25 }
    }
  }
}`
const byKey = (text: string, kind = 'entity') =>
  Object.fromEntries(
    scanFeatureSettings(text, kind, 'BP/pig.json').map(setting => [setting.key, setting])
  )

describe('feature settings', () => {
  it('finds a component in every scope, keyed by the scope itself', () => {
    const settings = byKey(entity)
    expect(settings.movement!.definition.group).toBe('Movement')
    expect(settings.movement!.occurrences).toEqual([
      {
        key: 'movement@components',
        scope: 'components',
        scopeLabel: 'Components',
        member: 'BP/pig.json',
        pointer: '/minecraft:entity/components/minecraft:movement/value',
        value: 0.25
      },
      {
        key: 'movement@minecraft:pig_baby',
        scope: 'minecraft:pig_baby',
        scopeLabel: 'minecraft:pig_baby',
        member: 'BP/pig.json',
        pointer: '/minecraft:entity/component_groups/minecraft:pig_baby/minecraft:movement/value',
        value: 0.35
      }
    ])
    // A value of the wrong type is not a setting, and its component cannot take another.
    expect(settings.health!.occurrences.map(occurrence => occurrence.value)).toEqual([10])
    expect(settings.health!.addable.map(entry => entry.key)).toEqual(['health@minecraft:pig_baby'])
    expect(settings.spawnable!.occurrences[0]).toMatchObject({ scope: 'description', value: true })
    expect(settings.summonable!.addable).toEqual([
      { key: 'summonable', scope: 'description', scopeLabel: 'Description' }
    ])
    expect(settings.attack!.occurrences).toEqual([])
    expect(settings.attack!.addable.map(entry => entry.key)).toEqual([
      'attack',
      'attack@minecraft:pig_baby',
      'attack@minecraft:pig_saddled'
    ])
  })

  it('reads and edits definitions with trailing commas', () => {
    const trailing = entity
      .replace('"value": 10, "max": 10 }', '"value": 10, "max": 10, }')
      .replace('"value": 0.25 }', '"value": 0.25, },')
    expect(byKey(trailing).health!.occurrences.map(occurrence => occurrence.value)).toEqual([10])
    expect(applyFeatureSettings(trailing, 'entity', { health: 30 })).toContain(
      '"minecraft:health": { "value": 30, "max": 30, },'
    )
  })

  it('edits every occurrence or one scope, keeping comments and formatting', () => {
    const everywhere = applyFeatureSettings(entity, 'entity', { movement: 0.4, health: 30 })
    expect(everywhere).toContain('// A pig')
    expect(everywhere).toContain('"minecraft:health": { "value": 30, "max": 30 }')
    expect(everywhere).toContain('"minecraft:pig_baby": { "minecraft:movement": { "value": 0.4 } }')
    expect(everywhere).toContain('"minecraft:movement": { "value": 0.4 }')
    const scoped = applyFeatureSettings(entity, 'entity', {
      movement: 0.4,
      'movement@minecraft:pig_baby': 0.5,
      spawnable: false
    })
    expect(scoped).toContain('"minecraft:pig_baby": { "minecraft:movement": { "value": 0.5 } }')
    expect(scoped).toContain('"minecraft:movement": { "value": 0.4 }')
    expect(scoped).toContain('"is_spawnable": false')
  })

  it('adds settings the base lacks only where asked, from their templates', () => {
    const edits = {
      attack: 3,
      collisionWidth: 2,
      collisionHeight: 3,
      'health@minecraft:pig_baby': 4,
      summonable: true
    }
    expect(applyFeatureSettings(entity, 'entity', edits)).toBe(entity)
    const added = applyFeatureSettings(entity, 'entity', edits, {
      add: new Set([
        'attack',
        'collisionWidth',
        'collisionHeight',
        'health@minecraft:pig_baby',
        'summonable'
      ])
    })
    expect(added).toContain('// A pig')
    const parsed = JSON.parse(added.replace('// A pig', ''))['minecraft:entity']
    expect(parsed.components['minecraft:attack']).toEqual({ damage: 3 })
    // Both collision settings land in the one component the first added.
    expect(parsed.components['minecraft:collision_box']).toEqual({ width: 2, height: 3 })
    expect(parsed.component_groups['minecraft:pig_baby']['minecraft:health']).toEqual({
      value: 4,
      max: 4
    })
    expect(parsed.description.is_summonable).toBe(true)
  })

  it('keys block permutations by their condition and reads bare component values', () => {
    const block = JSON.stringify({
      'minecraft:block': {
        description: { identifier: 'demo:lamp' },
        components: { 'minecraft:light_emission': 0, 'minecraft:map_color': '#112233' },
        permutations: [
          { condition: "q.block_state('demo:lit')", components: { 'minecraft:light_emission': 15 } }
        ]
      }
    })
    const settings = byKey(block, 'block')
    expect(
      settings.lightEmission!.occurrences.map(({ key, scopeLabel, value }) => [
        key,
        scopeLabel,
        value
      ])
    ).toEqual([
      ['lightEmission@components', 'Components', 0],
      ["lightEmission@q.block_state('demo:lit')", "When q.block_state('demo:lit')", 15]
    ])
    expect(settings.mapColor!.definition.type).toBe('color')
    expect(
      applyFeatureSettings(block, 'block', { "lightEmission@q.block_state('demo:lit')": 7 })
    ).toContain('"minecraft:light_emission":7}')
  })

  it('tries alternative shapes of an item component', () => {
    const item = (stack: unknown) =>
      JSON.stringify({ 'minecraft:item': { components: { 'minecraft:max_stack_size': stack } } })
    expect(byKey(item(16), 'item').maxStackSize!.occurrences[0]!.value).toBe(16)
    expect(byKey(item({ value: 1 }), 'item').maxStackSize!.occurrences[0]).toMatchObject({
      pointer: '/minecraft:item/components/minecraft:max_stack_size/value',
      value: 1
    })
  })

  it('validates types, ranges, colors, resource paths and scopes in one place', () => {
    const settings = scanFeatureSettings(entity, 'entity')
    const { values, issues } = validateFeatureSettings(settings, {
      health: 20,
      'movement@minecraft:pig_baby': 0.1,
      knockbackResistance: 2,
      loot: '../secret.json',
      'health@elsewhere': 3,
      unknown: 1
    })
    expect(values).toEqual({ health: 20, 'movement@minecraft:pig_baby': 0.1 })
    expect(issues.map(issue => [issue.field, issue.message])).toEqual([
      ['setting:knockbackResistance', 'Knockback resistance must be between 0 and 1.'],
      [
        'setting:loot',
        'Loot table takes a path inside the pack, such as loot_tables/entities/pig.json.'
      ],
      ['setting:health@elsewhere', expect.stringContaining('Health has no scope elsewhere')],
      ['setting:unknown', 'unknown is not a setting of this base.']
    ])
    const block = byKey(
      JSON.stringify({ 'minecraft:block': { components: { 'minecraft:map_color': '#112233' } } }),
      'block'
    )
    const color = (mapColor: string) => validateFeatureSettings([block.mapColor!], { mapColor })
    expect(color('#8a5a2b').issues).toEqual([])
    expect(color('brown').issues).toEqual([
      { field: 'setting:mapColor', message: 'Map color takes a color like #8a5a2b.' }
    ])
  })

  it('merges the settings of several members', () => {
    const client = JSON.stringify({ 'minecraft:entity': { components: {} } })
    const merged = mergeFeatureSettings([
      scanFeatureSettings(entity, 'entity', 'a.json'),
      scanFeatureSettings(client, 'entity', 'b.json')
    ])
    const movement = merged.find(setting => setting.key === 'movement')!
    expect(movement.occurrences.map(occurrence => occurrence.member)).toEqual(['a.json', 'a.json'])
    // Present somewhere, so the everywhere key no longer adds it.
    expect(movement.addable.some(entry => entry.key === 'movement')).toBe(false)
  })
})
