import { describe, expect, it } from 'vite-plus/test'
import { editAnimationSource, editModelSource } from './sourceCommands'
const geometry = {
  format_version: '1.12.0',
  'minecraft:geometry': [
    {
      description: { identifier: 'geometry.test' },
      bones: [
        {
          name: 'body',
          pivot: [0, 0, 0],
          cubes: [{ origin: [0, 0, 0], size: [1, 2, 3], uv: [0, 0], extension: 'keep' }]
        }
      ]
    }
  ]
}
const animation = {
  format_version: '1.8.0',
  animations: {
    'animation.test': {
      loop: true,
      animation_length: 1,
      bones: {
        body: { rotation: { '0.00': [0, 0, 0], '1': [1, 1, 1] }, extension: { keep: true } }
      },
      sound_effects: { '0.5': { effect: 'keep' } }
    }
  }
}
describe('source-preserving visual commands', () => {
  it('writes missing cube vectors even if they equal the editor defaults', () => {
    const source = {
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.test' },
          bones: [{ name: 'body', cubes: [{ uv: [0, 0] }] }]
        }
      ]
    }
    const next = editModelSource(JSON.stringify(source), source, 'geometry.test', [
      { op: 'cube_vector', bone: 'body', cube: 0, field: 'origin', value: [0, 0, 0] },
      { op: 'cube_vector', bone: 'body', cube: 0, field: 'size', value: [1, 1, 1] }
    ])
    expect(JSON.parse(next)['minecraft:geometry'][0].bones[0].cubes[0]).toEqual({
      origin: [0, 0, 0],
      size: [1, 1, 1],
      uv: [0, 0]
    })
  })

  it('applies structural commands sequentially without rewriting untouched source', () => {
    const source = JSON.stringify(geometry, null, 2) + '\n// retain footer\n'
    const edited = editModelSource(source, geometry, 'geometry.test', [
      { op: 'add_bone', bone: 'wing', parent: 'body', pivot: [1, 0, 0] },
      { op: 'add_cube', bone: 'wing', origin: [0, 0, 0], size: [1, 2, 1], uv: [8, 0] },
      { op: 'duplicate_cube', bone: 'wing', cube: 0 },
      { op: 'cube_vector', bone: 'wing', cube: 1, field: 'origin', value: [2, 0, 0] },
      { op: 'remove_cube', bone: 'wing', cube: 0 },
      { op: 'cube_uv', bone: 'wing', cube: 0, value: [16, 0] },
      { op: 'reparent_bone', bone: 'wing', parent: null }
    ])
    expect(edited.endsWith('\n// retain footer\n')).toBe(true)
    expect(edited).toContain('"extension": "keep"')
    const bones = JSON.parse(edited.replace('// retain footer', ''))['minecraft:geometry'][0].bones
    expect(bones[1]).toEqual({
      name: 'wing',
      pivot: [1, 0, 0],
      cubes: [{ origin: [2, 0, 0], size: [1, 2, 1], uv: [16, 0] }]
    })
    expect(geometry['minecraft:geometry'][0]!.bones).toHaveLength(1)
  })
  it('creates missing bone/cube arrays, rejects cycles and keeps per-face metadata', () => {
    const empty = { 'minecraft:geometry': [{ description: { identifier: 'empty' } }] }
    expect(
      JSON.parse(
        editModelSource(JSON.stringify(empty), empty, 'empty', [{ op: 'add_bone', bone: 'root' }])
      )['minecraft:geometry'][0].bones[0].name
    ).toBe('root')
    expect(() =>
      editModelSource(JSON.stringify(geometry), geometry, 'geometry.test', [
        { op: 'add_bone', bone: 'child', parent: 'body' },
        { op: 'reparent_bone', bone: 'body', parent: 'child' }
      ])
    ).toThrow('cycle')
    expect(() =>
      editModelSource(JSON.stringify(geometry), geometry, 'geometry.test', [
        { op: 'add_bone', bone: 'body' }
      ])
    ).toThrow('unique')
    expect(() =>
      editModelSource(JSON.stringify(geometry), geometry, 'geometry.test', [
        { op: 'face_uv', bone: 'body', cube: 0, face: 'north', uv: [0, 0], uv_size: [1, 1] }
      ])
    ).toThrow('per-face')
    const perFace = structuredClone(geometry)
    const cube: { uv: unknown } = perFace['minecraft:geometry'][0]!.bones[0]!.cubes[0]!
    cube.uv = {
      north: { uv: [0, 0], uv_size: [1, 2], material_instance: 'keep' }
    }
    const edited = editModelSource(JSON.stringify(perFace), perFace, 'geometry.test', [
      { op: 'face_uv', bone: 'body', cube: 0, face: 'north', uv: [2, 3], uv_size: [-1, 2] }
    ])
    expect(JSON.parse(edited)['minecraft:geometry'][0].bones[0].cubes[0].uv.north).toEqual({
      uv: [2, 3],
      uv_size: [-1, 2],
      material_instance: 'keep'
    })
  })
  it('patches selected cube and bone vectors while preserving comments, whitespace and unknown data', () => {
    const source =
      JSON.stringify(geometry, null, 2).replace('"size": [', '/* cube dimensions */ "size": [') +
      '\n// keep footer\n'
    const edited = editModelSource(source, geometry, 'geometry.test', [
      { op: 'cube_vector', bone: 'body', cube: 0, field: 'size', value: [2, 3, 4] },
      { op: 'bone_vector', bone: 'body', field: 'pivot', value: [1, 0, 0] }
    ])
    expect(edited).toContain('/* cube dimensions */')
    expect(edited).toContain('"extension": "keep"')
    expect(edited.endsWith('\n// keep footer\n')).toBe(true)
    expect(edited.replace(/\/\*.*?\*\//g, '').replace(/\/\/ keep footer/g, '')).toContain(
      '"pivot": ['
    )
    expect(edited).not.toBe(source)
  })
  it('retains exact source when a model vector already matches', () => {
    const source = JSON.stringify(geometry)
    expect(
      editModelSource(source, geometry, 'geometry.test', [
        { op: 'cube_vector', bone: 'body', cube: 0, field: 'size', value: [1, 2, 3] }
      ])
    ).toBe(source)
  })
  it('rejects ambiguous geometry/bone identities and missing cubes before producing a plan', () => {
    expect(() => editModelSource('{}', {}, 'geometry.test', [])).toThrow('modern')
    const duplicate = structuredClone(geometry)
    duplicate['minecraft:geometry'].push(duplicate['minecraft:geometry'][0]!)
    expect(() =>
      editModelSource(JSON.stringify(duplicate), duplicate, 'geometry.test', [])
    ).toThrow('unique')
    expect(() =>
      editModelSource(JSON.stringify(geometry), geometry, 'geometry.test', [
        { op: 'cube_vector', bone: 'body', cube: 99, field: 'size', value: [1, 1, 1] }
      ])
    ).toThrow('missing')
  })
  it('uses canonical keyframe semantics while preserving untouched timestamps, events and comments', async () => {
    const source = JSON.stringify(animation, null, 2).replace(
      '"1": [',
      '// keep this key\n            "1": ['
    )
    const edited = await editAnimationSource(source, animation, 'animation.test', [
      { op: 'set_keyframe', bone: 'body', channel: 'rotation', time: 0, value: [4, 5, 6] },
      { op: 'set_keyframe', bone: 'body', channel: 'rotation', time: 0, value: [7, 8, 9] },
      { op: 'set_keyframe', bone: 'body', channel: 'position', time: 2, value: [0, 2, 0] }
    ])
    expect(edited).toContain('// keep this key')
    expect(edited).toContain('"sound_effects": {')
    const value = JSON.parse(edited.replace('// keep this key', ''))
    expect(value.animations['animation.test'].bones.body.rotation).toEqual({
      '0': [7, 8, 9],
      '1': [1, 1, 1]
    })
    expect(value.animations['animation.test'].bones.body.position).toEqual({
      '0.0': [0, 0, 0],
      '2': [0, 2, 0]
    })
    expect(value.animations['animation.test'].animation_length).toBe(2)
    expect(value.animations['animation.test'].bones.body.extension).toEqual({ keep: true })
  })
  it('promotes a versioned expression to a key without leaving wrapper fields on the channel', async () => {
    const rotation = { expression: '2', version: 12 }
    const source = { animations: { clip: { bones: { body: { rotation } } } } }
    const edited = await editAnimationSource(JSON.stringify(source), source, 'clip', [
      { op: 'set_keyframe', bone: 'body', channel: 'rotation', time: 1, value: [1, 2, 3] }
    ])
    expect(JSON.parse(edited).animations.clip.bones.body.rotation).toEqual({
      '0.0': rotation,
      '1': [1, 2, 3]
    })
  })

  it('preserves comments inside a promoted versioned expression', async () => {
    const rotation = { expression: '2', version: 12 }
    const source = { animations: { clip: { bones: { body: { rotation } } } } }
    const text = JSON.stringify(source).replace('"expression"', '/* preserve me */ "expression"')
    const edited = await editAnimationSource(text, source, 'clip', [
      { op: 'set_keyframe', bone: 'body', channel: 'rotation', time: 1, value: [1, 2, 3] }
    ])
    expect(edited).toContain('/* preserve me */ "expression"')
    expect(
      JSON.parse(edited.replace('/* preserve me */', '')).animations.clip.bones.body.rotation
    ).toEqual({
      '0.0': rotation,
      '1': [1, 2, 3]
    })
  })

  it('refuses pre/post keys, duplicate numeric timestamps and malformed bone channels', async () => {
    for (const rotation of [
      { '0': { pre: [0, 0, 0], post: [1, 1, 1] } },
      { '0': [0, 0, 0], '0.0': [1, 1, 1] }
    ]) {
      const value = { animations: { clip: { bones: { body: { rotation } } } } }
      await expect(
        editAnimationSource(JSON.stringify(value), value, 'clip', [
          { op: 'set_keyframe', bone: 'body', channel: 'rotation', time: 0, value: [2, 2, 2] }
        ])
      ).rejects.toThrow(/timestamps|pre\/post/)
    }
    const expression = {
      animations: { clip: { bones: { body: { rotation: ['query.life_time', 0, 0] } } } }
    }
    await expect(
      editAnimationSource(JSON.stringify(expression), expression, 'clip', [
        { op: 'set_keyframe', bone: 'body', channel: 'rotation', time: 1, value: [1, 1, 1] }
      ])
    ).rejects.toThrow('expression vectors')
    await expect(
      editAnimationSource('{}', { animations: { clip: { bones: { body: false } } } }, 'clip', [
        { op: 'set_keyframe', bone: 'body', channel: 'rotation', time: 0, value: [1, 1, 1] }
      ])
    ).rejects.toThrow('malformed')
  })
})
