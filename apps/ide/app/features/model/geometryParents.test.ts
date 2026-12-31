import { describe, expect, it, vi } from 'vitest'
import { geometryEntryFromValue } from '@salplabs/editor-model'
import { loadGeometryParents } from './geometryParents'

const files: Record<string, unknown> = {
  'vanilla/models/sheared.geo.json': {
    format_version: '1.8.0',
    'geometry.sheep.sheared:geometry.quadruped': {
      bones: [{ name: 'leg0', cubes: [{ origin: [0, 0, 0], size: [4, 12, 4] }] }]
    }
  },
  'vanilla/models/quadruped.geo.json': {
    format_version: '1.8.0',
    'geometry.quadruped': {
      texturewidth: 64,
      bones: [{ name: 'body', cubes: [{ origin: [0, 0, 0], size: [8, 16, 6] }] }]
    }
  }
}

function query() {
  return {
    readText: vi.fn(async (path: string) => JSON.stringify(files[path])),
    parseJsonc: (text: string) => JSON.parse(text) as unknown,
    requestLightningFind: vi.fn(async ({ matches }: { matches: string[] }) =>
      Object.entries(files)
        .filter(([, value]) =>
          Object.keys(value as object).some(key => key.split(':')[0] === matches[0])
        )
        .map(([path]) => path)
    )
  }
}

describe('loadGeometryParents', () => {
  it('resolves parents in other files, and their parents in turn', async () => {
    const sheep = {
      format_version: '1.8.0',
      'geometry.sheep:geometry.sheep.sheared': {
        bones: [{ name: 'leg0', cubes: [{ origin: [0, 6, 0], size: [4, 6, 4] }] }]
      }
    }
    const source = query()
    const parent = await loadGeometryParents(source, sheep)
    const entry = geometryEntryFromValue(sheep, 'geometry.sheep', { parent }) as {
      description?: { texture_width?: number }
      bones: Array<{ name: string; cubes: unknown[] }>
    }
    expect(entry.description?.texture_width).toBe(64)
    expect(entry.bones.map(bone => [bone.name, bone.cubes.length])).toEqual([
      ['body', 1],
      ['leg0', 2]
    ])
  })

  it('looks nothing up for a document without external parents', async () => {
    const source = query()
    await loadGeometryParents(source, { 'minecraft:geometry': [] })
    expect(source.requestLightningFind).not.toHaveBeenCalled()
  })
})
