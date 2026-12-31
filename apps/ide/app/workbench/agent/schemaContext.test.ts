import { describe, expect, it } from 'vite-plus/test'
import { schemaLookupContext } from './schemaContext'
import { executeIdeTool, type AgentWorkspace } from './tools'
import type { JsonEditorModel } from '@salplabs/ide-runtime/protocol'

const table = {
  pools: [
    {
      conditions: [{ condition: 'random_chance', chance: 0.5 }],
      entries: [
        {
          type: 'item',
          name: 'minecraft:stone',
          expand: false,
          functions: [{ function: 'set_count', count: { min: 0, max: 3 } }]
        }
      ]
    }
  ]
}

describe('bounded effective schema context', () => {
  it('preserves conditional/discriminated siblings and zero/false values from unsaved JSONC', () => {
    const context = schemaLookupContext(
      '/pools/0/entries/0/functions/0/count',
      null,
      `// unsaved\n${JSON.stringify(table)}`
    )
    expect(context.complete).toBe(true)
    expect(JSON.parse(context.source)).toEqual(table)
    expect(context.notes).toEqual([])
    expect(context.pointer).toBe('/pools/0/entries/0/functions/0/count')
    const missing = schemaLookupContext(
      '/pools/0/entries/0/functions/0/new_field',
      '1.21.0',
      JSON.stringify(table)
    )
    const source = JSON.parse(missing.source)
    expect(source.pools[0].entries[0].functions[0]).toMatchObject({
      function: 'set_count',
      count: { min: 0, max: 3 },
      new_field: {}
    })
  })

  it('replaces declared identities and remaps keyed definition pointers without copying project declarations', () => {
    const source = JSON.stringify({
      format_version: '1.21.0',
      'minecraft:entity': {
        description: { identifier: 'demo:private_entity' },
        components: { 'minecraft:health': { value: 20 } }
      }
    })
    const entity = schemaLookupContext(
      '/minecraft:entity/components/minecraft:health',
      '1.21.0',
      source
    )
    expect(entity.source).not.toContain('demo:private_entity')
    expect(JSON.parse(entity.source)['minecraft:entity'].description.identifier).toMatch(
      /^salp_schema_[a-f0-9]+:lookup_\d+$/
    )
    expect(entity.notes.join(' ')).toContain('identities')
    const animation = JSON.stringify({
      animations: {
        'animation.demo.private': {
          loop: true,
          animation_length: 2,
          bones: { head: { rotation: [0, 0, 0] } }
        }
      }
    })
    const first = schemaLookupContext(
      '/animations/animation.demo.private/bones/head',
      null,
      animation
    )
    const second = schemaLookupContext(
      '/animations/animation.demo.private/bones/head',
      null,
      animation
    )
    expect(first.source).not.toContain('animation.demo.private')
    expect(first.pointer).toMatch(
      /^\/animations\/animation\.salp_schema_[a-f0-9]+_\d+\/bones\/head$/
    )
    expect(first.pointer).not.toBe(second.pointer)
    const key = first.pointer.split('/')[2]!
    expect(JSON.parse(first.source).animations[key]).toMatchObject({
      loop: true,
      animation_length: 2
    })
    const planned = schemaLookupContext('/animations/animation.demo.private/bones', null, null)
    expect(planned.source).not.toContain('animation.demo.private')
    expect(planned.pointer).not.toContain('animation.demo.private')
  })

  it('preserves source structure and replaces manifest declarations without changing UUID references', () => {
    const original = '00000000-0000-0000-0000-000000000001'
    const context = schemaLookupContext(
      '/header',
      null,
      JSON.stringify({
        header: { uuid: original },
        modules: [{ uuid: original, type: 'data' }],
        dependencies: [{ uuid: original }]
      })
    )
    const value = JSON.parse(context.source)
    expect(value.header.uuid).not.toBe(original)
    expect(value.modules[0].uuid).not.toBe(original)
    expect(value.dependencies[0].uuid).toBe(original)
  })

  it('bounds context while prioritizing the requested branch and scalar discriminator siblings', () => {
    const entries = Array.from({ length: 64 }, (_, index) => ({
      unrelated: Array.from({ length: 70 }, () => ({})),
      type: 'item',
      value: index
    }))
    const context = schemaLookupContext(
      '/pools/0/entries/63',
      null,
      JSON.stringify({ pools: [{ entries }] })
    )
    expect(JSON.parse(context.source).pools[0].entries[63]).toMatchObject({
      type: 'item',
      value: 63
    })
    expect(context.complete).toBe(false)
    expect(context.notes.join(' ')).toContain('shortened')
    expect(new TextEncoder().encode(context.source).length).toBeLessThanOrEqual(32_000)
    expect(() => schemaLookupContext('/pools/999999999999999999', null, null)).toThrow(
      'array indexes below 64'
    )
  })

  it('discloses missing, malformed and oversized context instead of claiming a resolved conditional branch', () => {
    for (const source of [null, '{"pools":', '{"huge":"' + 'x'.repeat(128_001) + '"}']) {
      const context = schemaLookupContext('/pools/0/conditions/0', null, source)
      expect(context.complete).toBe(false)
      expect(context.notes.join(' ')).toMatch(/conditional|discriminator/)
    }
  })

  it('passes effective discriminator context to the existing schema host and preserves failed lookup outcomes', async () => {
    const model = (pointer: string, property: string | null): JsonEditorModel => ({
      fileType: 'lootTable',
      pointer,
      properties: property
        ? [
            {
              name: property,
              types: ['number'],
              properties: [],
              value_options: [],
              values: [],
              default: null
            } as unknown as JsonEditorModel['properties'][number]
          ]
        : [],
      allowsDynamicProperties: false,
      dynamicProperties: null,
      valid: true,
      diagnostics: []
    })
    const workspace = {
      readText: async () => JSON.stringify(table),
      listDirectory: async () => [],
      knowledge: {
        schemaModels: async (_path: string, source: string, pointers: readonly string[]) => {
          const current = JSON.parse(source).pools[0].conditions[0]
          expect(current.condition).toBe('random_chance')
          return [
            model(pointers[0]!, pointers[0]!.endsWith('/unknown') ? null : 'chance'),
            model(pointers[1]!, null)
          ]
        }
      }
    } as unknown as AgentWorkspace
    const result = await executeIdeTool(workspace, 'LookupSchema', {
      path: 'BP/loot_tables/table.json',
      pointer: '/pools/0/conditions/0'
    })
    expect(result.ok).toBe(true)
    expect(result.output).toContain('chance')
    expect(
      await executeIdeTool(workspace, 'LookupSchema', {
        path: 'BP/loot_tables/table.json',
        pointer: '/pools/0/conditions/0/unknown'
      })
    ).toMatchObject({ ok: false, output: expect.stringContaining('Nothing is defined') })
  })
})
