import { describe, expect, it, vi } from 'vite-plus/test'
import {
  externalGeometryParents,
  geometryEntryFromValue,
  geometryFormatVersion,
  geometryParentLookup,
  geometryIdentifiersFromValue,
  parseGeometryJson,
  transformOldModels
} from './parseGeometry'

const parseStrict = (text: string) => JSON.parse(text)

describe('parseGeometryJson', () => {
  it('parses modern minecraft:geometry arrays via host parser', async () => {
    const entry = await parseGeometryJson(
      JSON.stringify({
        format_version: '1.12.0',
        'minecraft:geometry': [
          {
            description: { identifier: 'geometry.demo.cow', texture_width: 64, texture_height: 64 },
            bones: [{ name: 'body' }]
          }
        ]
      }),
      'geometry.demo.cow',
      parseStrict
    )
    expect(entry?.description?.identifier).toBe('geometry.demo.cow')
    expect(entry?.bones).toHaveLength(1)
  })

  it('parses a modern single-object minecraft:geometry via host parser', async () => {
    const entry = await parseGeometryJson(
      JSON.stringify({
        format_version: '1.16.0',
        'minecraft:geometry': {
          description: { identifier: 'geometry.single.cow' },
          bones: [{ name: 'body' }]
        }
      }),
      'geometry.single.cow',
      parseStrict
    )
    expect(entry?.description?.identifier).toBe('geometry.single.cow')
    expect(entry?.bones).toEqual([{ name: 'body' }])
  })

  it('transforms legacy 1.8.0 top-level geometry.* models', async () => {
    const entry = await parseGeometryJson(
      JSON.stringify({
        format_version: '1.8.0',
        'geometry.cow': {
          texturewidth: 64,
          textureheight: 32,
          bones: [{ name: 'body' }]
        }
      }),
      'geometry.cow',
      parseStrict
    )
    expect(entry?.description?.identifier).toBe('geometry.cow')
    expect(entry?.description?.texture_width).toBe(64)
    expect(entry?.description?.texture_height).toBe(32)
    expect(entry?.bones).toEqual([{ name: 'body' }])
  })

  it('keeps custom fields from a legacy nested description during normalization', async () => {
    const entry = await parseGeometryJson(
      JSON.stringify({
        format_version: '1.8.0',
        'geometry.legacy': {
          description: { custom_description: { keep: true } },
          texturewidth: 16,
          textureheight: 16,
          bones: []
        }
      }),
      'geometry.legacy',
      parseStrict
    )
    expect(entry?.description).toMatchObject({
      identifier: 'geometry.legacy',
      custom_description: { keep: true }
    })
  })

  it('uses the host salp_json parser for JSONC text', async () => {
    const parseJsonc = vi.fn(async () => ({
      format_version: '1.12.0',
      'minecraft:geometry': [{ description: { identifier: 'geometry.cow' }, bones: [] }]
    }))
    const entry = await parseGeometryJson(
      `{
      // cow geometry
      "format_version": "1.12.0",
      "minecraft:geometry": [{
        "description": { "identifier": "geometry.cow" },
        "bones": []
      }]
    }`,
      'geometry.cow',
      parseJsonc
    )
    expect(parseJsonc).toHaveBeenCalledOnce()
    expect(entry?.description?.identifier).toBe('geometry.cow')
  })

  it('returns null when the host parser rejects the source', async () => {
    const entry = await parseGeometryJson('{ bad', null, () => {
      throw new Error('parse failed')
    })
    expect(entry).toBeNull()
  })

  it('selects the matching identifier among multiple entries', async () => {
    const entry = await parseGeometryJson(
      JSON.stringify({
        'minecraft:geometry': [
          { description: { identifier: 'geometry.a' }, bones: [] },
          { description: { identifier: 'geometry.b' }, bones: [{ name: 'b' }] }
        ]
      }),
      'geometry.b',
      parseStrict
    )
    expect(entry?.bones).toEqual([{ name: 'b' }])
  })

  it('lists all identifiers from a multi-entry document', () => {
    expect(
      geometryIdentifiersFromValue({
        'minecraft:geometry': [
          { description: { identifier: 'geometry.a' } },
          { description: { identifier: 'geometry.b' } }
        ]
      })
    ).toEqual(['geometry.a', 'geometry.b'])
  })

  it('lists the identifier from a single-object geometry document', () => {
    expect(
      geometryIdentifiersFromValue({
        'minecraft:geometry': {
          description: { identifier: 'geometry.single' }
        }
      })
    ).toEqual(['geometry.single'])
  })

  it('returns null when a requested identifier is missing', async () => {
    const entry = await parseGeometryJson(
      JSON.stringify({
        'minecraft:geometry': [{ description: { identifier: 'geometry.a' }, bones: [] }]
      }),
      'geometry.missing',
      parseStrict
    )
    expect(entry).toBeNull()
  })
})

describe('geometryEntryFromValue', () => {
  it('accepts already-parsed values', () => {
    const entry = geometryEntryFromValue(
      { 'geometry.x': { texturewidth: 16, bones: [] } },
      'geometry.x'
    )
    expect(entry?.description?.texture_width).toBe(16)
  })

  it('resolves legacy inheritance: a child adds its cubes to its parent bones', () => {
    const sheep = {
      format_version: '1.8.0',
      'geometry.sheep.sheared': {
        texturewidth: 64,
        bones: [
          { name: 'body', cubes: [{ origin: [0, 0, 0], size: [8, 16, 6] }] },
          { name: 'leg0', cubes: [{ origin: [0, 0, 0], size: [4, 12, 4] }] }
        ]
      },
      'geometry.sheep:geometry.sheep.sheared': {
        bones: [{ name: 'leg0', cubes: [{ origin: [0, 6, 0], size: [4, 6, 4], inflate: 0.5 }] }]
      }
    }
    expect(geometryIdentifiersFromValue(sheep)).toEqual([
      'geometry.sheep.sheared',
      'geometry.sheep'
    ])
    const entry = geometryEntryFromValue(sheep, 'geometry.sheep') as {
      description?: { identifier?: string; texture_width?: number }
      bones: Array<{ name: string; cubes: unknown[] }>
    }
    expect(entry.description).toMatchObject({ identifier: 'geometry.sheep', texture_width: 64 })
    expect(entry.bones.map(bone => [bone.name, bone.cubes.length])).toEqual([
      ['body', 1],
      ['leg0', 2]
    ])
  })

  it('resolves a legacy parent defined in another file through the lookup', () => {
    const child = {
      format_version: '1.8.0',
      'geometry.sheep:geometry.sheep.sheared': {
        bones: [{ name: 'leg0', cubes: [{ origin: [0, 6, 0], size: [4, 6, 4] }] }]
      }
    }
    const shorn = geometryEntryFromValue({
      format_version: '1.8.0',
      'geometry.sheep.sheared': {
        texturewidth: 64,
        bones: [{ name: 'leg0', cubes: [{ origin: [0, 0, 0], size: [4, 12, 4] }] }]
      }
    })
    expect(externalGeometryParents(child)).toEqual(['geometry.sheep.sheared'])
    const parent = vi.fn((id: string) => (id === 'geometry.sheep.sheared' ? shorn : null))
    const entry = geometryEntryFromValue(child, 'geometry.sheep', { parent }) as {
      description?: { texture_width?: number }
      bones: Array<{ name: string; cubes: unknown[] }>
    }
    expect(parent).toHaveBeenCalledWith('geometry.sheep.sheared')
    expect(entry.description?.texture_width).toBe(64)
    expect(entry.bones.map(bone => [bone.name, bone.cubes.length])).toEqual([['leg0', 2]])
    // Without a lookup the child stands alone.
    expect(geometryEntryFromValue(child, 'geometry.sheep')?.bones).toHaveLength(1)
  })

  it('prefers a parent the document defines and survives inheritance cycles', () => {
    const cyclic = {
      'geometry.a:geometry.b': { bones: [{ name: 'a', cubes: [] }] },
      'geometry.b:geometry.a': { bones: [{ name: 'b', cubes: [] }] }
    }
    const parent = vi.fn(() => null)
    const entry = geometryEntryFromValue(cyclic, 'geometry.a', { parent }) as {
      bones: Array<{ name: string }>
    }
    expect(entry.bones.map(bone => bone.name).sort()).toEqual(['a', 'b'])
    expect(parent).not.toHaveBeenCalled()
    expect(externalGeometryParents(cyclic)).toEqual([])
  })

  it('names a legacy child by its base identifier when its parent is missing', () => {
    const child = { 'geometry.a:geometry.missing': { bones: [{ name: 'a', cubes: [] }] } }
    expect(geometryIdentifiersFromValue(child)).toEqual(['geometry.a'])
    for (const parent of [undefined, () => null])
      expect(geometryEntryFromValue(child, 'geometry.a', { parent })?.description).toMatchObject({
        identifier: 'geometry.a'
      })
  })

  it('resolves parents across documents, ending cross-file cycles', () => {
    const documents: Record<string, unknown> = {
      'geometry.b': { 'geometry.b:geometry.c': { bones: [{ name: 'b', cubes: [] }] } },
      'geometry.c': { 'geometry.c:geometry.b': { bones: [{ name: 'c', cubes: [] }] } }
    }
    const documentFor = vi.fn((id: string) => documents[id])
    const lookup = geometryParentLookup(documentFor)
    const child = { 'geometry.a:geometry.b': { bones: [{ name: 'a', cubes: [] }] } }
    const entry = geometryEntryFromValue(child, 'geometry.a', { parent: lookup }) as {
      bones: Array<{ name: string }>
    }
    expect(entry.bones.map(bone => bone.name).sort()).toEqual(['a', 'b', 'c'])
    expect(lookup('geometry.b')).toBe(lookup('geometry.b'))
    expect(lookup('geometry.missing')).toBeNull()
    expect(documentFor).toHaveBeenCalledTimes(3)
  })

  it('reports the authored format version, before modernizing', () => {
    expect(geometryFormatVersion({ format_version: '1.8.0', 'geometry.a': {} })).toBe('1.8.0')
    expect(geometryFormatVersion({ 'minecraft:geometry': [] })).toBeNull()
  })
})

describe('transformOldModels', () => {
  it('leaves modern geometry untouched', () => {
    const input = {
      'minecraft:geometry': [{ description: { identifier: 'geometry.x' } }]
    }
    expect(transformOldModels(input)).toBe(input)
  })

  it('normalizes a modern single geometry object without dropping top-level data', () => {
    const input = {
      format_version: '1.16.0',
      metadata: { source: 'single' },
      'minecraft:geometry': {
        description: { identifier: 'geometry.single' }
      }
    }
    const normalized = transformOldModels(input)
    expect(normalized.format_version).toBe('1.16.0')
    expect(normalized.metadata).toEqual({ source: 'single' })
    expect(normalized['minecraft:geometry']).toEqual([input['minecraft:geometry']])
  })
})
