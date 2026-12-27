import { describe, expect, it } from 'vite-plus/test'
import { modelAgentToolkit } from './agentModelToolkit'

const geometry = {
  'minecraft:geometry': [
    {
      description: { identifier: 'geometry.test', texture_width: 16, texture_height: 16 },
      bones: [
        {
          name: 'root',
          pivot: [0, 0, 0],
          cubes: [{ origin: [0, 0, 0], size: [2, 4, 6], uv: [0, 0] }]
        },
        { name: 'child', parent: 'root', cubes: [] }
      ]
    }
  ]
}

describe('canonical agent model inspection', () => {
  it('reports hierarchy, reflected bounds and logical UVs from the geometry compiler', () => {
    const result = modelAgentToolkit.inspect(geometry)
    expect(result.identifier).toBe('geometry.test')
    expect(result.bounds).toEqual({ min: [-2, 0, 0], max: [0, 4, 6] })
    expect(result.textureSize).toEqual([16, 16])
    expect(result.bones.map(bone => [bone.name, bone.parent, bone.cubes])).toEqual([
      ['root', null, 1],
      ['child', 'root', 0]
    ])
    expect(result.faces).toHaveLength(6)
    expect(result.faces.every(face => face.uv.length === 8)).toBe(true)
    expect(result.materials).toEqual(['default'])
  })
  it('migrates legacy geometry for inspection and requires an explicit selection for ambiguity', () => {
    expect(
      modelAgentToolkit.inspect({
        'geometry.old': { texturewidth: 32, textureheight: 32, bones: [] }
      }).identifier
    ).toBe('geometry.old')
    const value = {
      'minecraft:geometry': [
        ...geometry['minecraft:geometry'],
        { description: { identifier: 'geometry.other' }, bones: [] }
      ]
    }
    expect(() => modelAgentToolkit.inspect(value)).toThrow('Choose geometry_id')
    expect(modelAgentToolkit.inspect(value, 'geometry.other').identifier).toBe('geometry.other')
  })
  it('bounds work before compiling excessive geometry', () => {
    expect(() =>
      modelAgentToolkit.inspect({
        'minecraft:geometry': [{ bones: Array.from({ length: 257 }, () => ({ name: 'a' })) }]
      })
    ).toThrow('256 bones')
  })
})
