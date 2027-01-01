import { toViewerAnimationClips } from './viewerAnimation'
import { describe, expect, it } from 'vite-plus/test'
import {
  mergeAnimationDocuments,
  parseAnimationDocument,
  serializeAnimationDocument,
  type AnimationClip
} from './animationDocument'
import { inferredAnimationLength, keyframeTimesFromClip } from './animationClip'
import { removeAnimationEvent, setAnimationEvent, moveAnimationEvent } from './animationEvents'
import {
  getBoneKeyframeValues,
  getBoneKeyframeDelta,
  bonesKeyedAt,
  moveKeyframe,
  renameBoneInAnimationDocument,
  animationBoneRenameCollides,
  removeKeyframeAt,
  removeBoneKeyframeChannelAt,
  removeAnimationChannelClusterAt,
  removeAnimationBoneData
} from './animationKeys'
import {
  getBoneKeyframeChannelDetail,
  getBoneKeyframeSideDetail,
  canMaterializeBoneKeyframeChannel,
  evaluateKeyframePreview
} from './keyframeDetails'
import {
  convertBoneKeyframeChannelFormat,
  setBoneKeyframeChannelRaw,
  setBoneKeyframeChannelSide,
  setBoneKeyframeChannelValue,
  setBoneKeyframeTransformChannel,
  setPoseKeyframesWithResult,
  copyKeyframes,
  pasteKeyframes
} from './animationEditor'

const SAMPLE = `{
  "format_version": "1.8.0",
  "animations": {
    "animation.cow.walk": {
      "loop": true,
      "animation_length": 1.5,
      "bones": {
        "body": {
          "rotation": {
            "0.0": [0, 0, 0],
            "0.5": "query.anim_time * 90",
            "1.0": { "post": [10, 0, 0], "lerp_mode": "catmullrom" }
          },
          "relative_to": { "rotation": "entity" }
        },
        "leg0": {
          "position": { "0.0": [0, 0, 0] },
          "rotation": { "0.0": [0, 0, 0] }
        }
      },
      "particle_effects": { "0.0": { "effect": "smoke" } }
    }
  }
}
`

const CLAM_SAMPLE = `{
  "format_version": "1.8.0",
  "animations": {
    "animation.clam.bob": {
      "animation_length": 1,
      "bones": {
        "body": {
          "rotation": {
            "0.0": [0, 0, 0],
            "1.0": [0, 10, 0]
          }
        }
      }
    }
  }
}`

describe('animationEditor', () => {
  it('round-trips versioned expressions and previews them through the viewer conversion', async () => {
    const wrapped = (expression: string) => ({ expression, version: 12 })
    const source = {
      format_version: '1.8.0',
      animations: {
        'animation.versioned': {
          start_delay: wrapped('0.1'),
          loop_delay: wrapped('0.2'),
          anim_time_update: wrapped('q.anim_time + q.delta_time'),
          blend_weight: wrapped('0.5'),
          bones: {
            root: {
              position: wrapped('2'),
              rotation: [wrapped('3'), 4, wrapped('5')],
              scale: { '0': wrapped('1'), '1': { pre: [wrapped('2'), 3, 4], post: wrapped('5') } }
            }
          }
        }
      }
    }
    const document = await parseAnimationDocument(JSON.stringify(source))
    const clip = document.animations['animation.versioned']!
    expect(clip.start_delay).toEqual(wrapped('0.1'))
    expect(JSON.parse(serializeAnimationDocument(document))).toEqual(source)
    expect(keyframeTimesFromClip(clip)).toEqual([0, 1])
    const viewer = toViewerAnimationClips(document)['animation.versioned']!
    expect(viewer.bones).toEqual({
      root: {
        position: '2',
        rotation: ['3', 4, '5'],
        scale: { 0: '1', 1: { pre: ['2', 3, 4], post: '5' } }
      }
    })
    expect(evaluateKeyframePreview(wrapped('2'), 0)).toEqual([2, 2, 2])
    expect(getBoneKeyframeSideDetail(clip, 'root', 0, 'scale', 'post').molang).toBe('1')
    const edited = setBoneKeyframeChannelValue(clip, 'root', 0, 'position', '7')
    expect((edited.bones.root!.position as Record<string, unknown>)['0']).toEqual(wrapped('7'))
    const editedVector = setBoneKeyframeChannelValue(clip, 'root', 0, 'rotation', [6, 7, 8])
    expect((editedVector.bones.root!.rotation as Record<string, unknown>)['0']).toEqual([
      wrapped('6'),
      7,
      wrapped('8')
    ])
    const prepost = convertBoneKeyframeChannelFormat(clip, 'root', 0, 'position', 'prepost')
    expect(prepost.changed).toBe(true)
    const simple = convertBoneKeyframeChannelFormat(prepost.clip, 'root', 0, 'position', 'simple')
    expect(simple.changed).toBe(true)
    expect((simple.clip.bones.root!.position as Record<string, unknown>)['0']).toEqual(wrapped('2'))
    expect(
      removeBoneKeyframeChannelAt(clip, 'root', 0, 'position').bones.root!.position
    ).toBeUndefined()
    expect(JSON.parse(serializeAnimationDocument(document))).toEqual(source)
  })
  function keyframe(value: unknown, time: string): unknown {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)[time]
      : undefined
  }

  it('loads clips from clam.animation.json documents', async () => {
    const document = await parseAnimationDocument(CLAM_SAMPLE)
    expect(Object.keys(document.animations)).toEqual(['animation.clam.bob'])
    expect(document.animations['animation.clam.bob']?.animation_length).toBe(1)
  })

  it('round-trips Molang strings, object keyframes, bone extras, and clip extras', async () => {
    const doc = await parseAnimationDocument(SAMPLE)
    const clip = doc.animations['animation.cow.walk']!
    expect(clip.loop).toBe(true)
    expect(clip.animation_length).toBe(1.5)
    expect(clip.extras?.particle_effects).toEqual({ '0.0': { effect: 'smoke' } })
    expect(keyframe(clip.bones.body?.rotation, '0.5')).toBe('query.anim_time * 90')
    expect(keyframe(clip.bones.body?.rotation, '1.0')).toEqual({
      post: [10, 0, 0],
      lerp_mode: 'catmullrom'
    })
    expect(clip.bones.body?.extras?.relative_to).toEqual({ rotation: 'entity' })

    const again = await parseAnimationDocument(serializeAnimationDocument(doc))
    expect(again).toEqual(doc)
  })

  it('setPoseKeyframesWithResult writes vectors without dropping opaque keys', async () => {
    const doc = await parseAnimationDocument(SAMPLE)
    const clip = doc.animations['animation.cow.walk']!
    const { clip: next } = setPoseKeyframesWithResult(clip, 0.25, {
      body: { position: [1, 2, 3], rotation: [4, 5, 6], scale: [1, 1, 1] }
    })
    expect(keyframe(next.bones.body?.rotation, '0.5')).toBe('query.anim_time * 90')
    expect(keyframe(next.bones.body?.rotation, '1.0')).toEqual({
      post: [10, 0, 0],
      lerp_mode: 'catmullrom'
    })
    expect(next.bones.body?.extras?.relative_to).toEqual({ rotation: 'entity' })
    expect(keyframe(next.bones.body?.rotation, '0.25')).toEqual([4, 5, 6])
    expect(keyframe(next.bones.body?.position, '0.25')).toEqual([1, 2, 3])
    expect(next.extras?.particle_effects).toEqual({ '0.0': { effect: 'smoke' } })
  })

  it('collects keyframe times from mixed channel values', async () => {
    const doc = await parseAnimationDocument(SAMPLE)
    expect(keyframeTimesFromClip(doc.animations['animation.cow.walk']!)).toEqual([0, 0.5, 1])
  })

  it('toViewerAnimationClips flattens bone extras and reduces object keyframes', async () => {
    const doc = await parseAnimationDocument(SAMPLE)
    const clips = toViewerAnimationClips(doc)
    const walk = clips['animation.cow.walk'] as {
      bones: Record<string, Record<string, unknown>>
      particle_effects: unknown
      loop: boolean
      animation_length: number
    }
    expect(walk.loop).toBe(true)
    expect(walk.animation_length).toBe(1.5)
    expect(walk.particle_effects).toEqual({ '0.0': { effect: 'smoke' } })
    expect(walk.bones.body?.relative_to).toEqual({ rotation: 'entity' })
    expect(walk.bones.body?.rotation).toEqual({
      '0.0': [0, 0, 0],
      '0.5': 'query.anim_time * 90',
      '1.0': { post: [10, 0, 0], lerp_mode: 'catmullrom' }
    })
    expect(walk.bones.body?.extras).toBeUndefined()
  })

  it('infers animation_length from keyframe times when declared length is shorter', async () => {
    const doc = await parseAnimationDocument(`{
      "format_version": "1.8.0",
      "animations": {
        "animation.test": {
          "bones": {
            "body": { "rotation": { "0.0": [0, 0, 0], "2.5": [10, 0, 0] } }
          }
        }
      }
    }`)
    const clip = doc.animations['animation.test']!
    expect(inferredAnimationLength(clip)).toBe(2.5)
    expect(
      (toViewerAnimationClips(doc)['animation.test'] as { animation_length: number })
        .animation_length
    ).toBe(2.5)
  })

  it('preserves scalar Bedrock modifiers and event-only timestamps', async () => {
    const doc = await parseAnimationDocument(`{
      "format_version": "1.8.0",
      "animations": {
        "animation.scalar": {
          "bones": { "body": { "scale": 0.5, "rotation": { "1.25": 15 } } },
          "blend_weight": 0,
          "sound_effects": { "2.5": { "effect": "step" } },
          "timeline": { "3.0": ["q.foo"] }
        }
      }
    }`)
    const clip = doc.animations['animation.scalar']!
    expect(clip.bones.body?.scale).toBe(0.5)
    expect(
      (toViewerAnimationClips(doc)['animation.scalar'] as { blend_weight: number }).blend_weight
    ).toBe(0)
    expect(keyframe(clip.bones.body?.rotation, '1.25')).toBe(15)
    expect(keyframeTimesFromClip(clip)).toEqual([0, 1.25, 2.5, 3])
    expect(inferredAnimationLength(clip)).toBe(3)
    expect(
      (
        toViewerAnimationClips(doc)['animation.scalar'] as {
          bones: Record<string, Record<string, unknown>>
        }
      ).bones.body?.scale
    ).toBe(0.5)
  })

  it('round-trips once, hold, relative rotation, and explicit false metadata', async () => {
    const source = `{
      "format_version": "1.8.0",
      "animations": {
        "animation.once": { "loop": false, "override_previous_animation": false, "bones": { "root": { "relative_to": { "rotation": "entity" } } } },
        "animation.hold": { "loop": "hold_on_last_frame", "bones": {} }
      }
    }`
    const doc = await parseAnimationDocument(source)
    const output = JSON.parse(serializeAnimationDocument(doc)) as {
      animations: Record<string, Record<string, unknown>>
    }
    expect(output.animations['animation.once']?.loop).toBe(false)
    expect(output.animations['animation.once']?.override_previous_animation).toBe(false)
    expect(output.animations['animation.once']?.bones).toEqual({
      root: { relative_to: { rotation: 'entity' } }
    })
    expect(output.animations['animation.hold']?.loop).toBe('hold_on_last_frame')
  })

  it('round-trips Bedrock start and loop delay Molang metadata', async () => {
    const source = `{
      "format_version": "1.8.0",
      "animations": {
        "animation.delayed": {
          "start_delay": "query.foo",
          "loop_delay": "math.max(0, query.bar)",
          "bones": {}
        }
      }
    }`
    const doc = await parseAnimationDocument(source)
    const clip = doc.animations['animation.delayed']!
    expect(clip.start_delay).toBe('query.foo')
    expect(clip.loop_delay).toBe('math.max(0, query.bar)')
    expect(JSON.parse(serializeAnimationDocument(doc))).toEqual(JSON.parse(source))
  })

  it('keeps optional event-only clips without manufacturing a bones object', async () => {
    const source = `{
      "format_version": "1.8.0",
      "animations": {
        "animation.event_only": {
          "sound_effects": { "1.0": { "effect": "step" } }
        }
      }
    }`
    const doc = await parseAnimationDocument(source)
    expect(doc.animations['animation.event_only']?.bonesPresent).toBe(false)
    expect(JSON.parse(serializeAnimationDocument(doc))).toEqual(JSON.parse(source))
  })

  it('preserves extra components of static and keyed animation vectors', async () => {
    const body = { position: [1, 2, 3, 4], rotation: { '0': ['v.angle', 0, 0, 9] } }
    const doc = await parseAnimationDocument(
      JSON.stringify({
        animations: { 'animation.test': { bones: { body } } }
      })
    )
    expect(
      JSON.parse(serializeAnimationDocument(doc)).animations['animation.test'].bones.body
    ).toEqual(body)
  })

  it('preserves empty and malformed channels instead of silently dropping them', async () => {
    const source = `{
      "format_version": "1.8.0",
      "animations": {
        "animation.opaque": {
          "animation_length": "query.foo",
          "anim_time_update": 3,
          "blend_weight": { "query": "query.foo" },
          "bones": {
            "body": {
              "position": {},
              "rotation": { "0.0": [1, 2] },
              "scale": { "0.0": null, "1.0": [1, 1, 1] }
            }
          }
        }
      }
    }`
    const doc = await parseAnimationDocument(source)
    const clip = doc.animations['animation.opaque']!
    expect(clip.extras?.animation_length).toBe('query.foo')
    expect(clip.extras?.anim_time_update).toBe(3)
    expect(clip.extras?.blend_weight).toEqual({ query: 'query.foo' })
    expect(clip.bones.body?.extras?.position).toEqual({})
    expect(keyframe(clip.bones.body?.rotation, '0.0')).toEqual([1, 2])
    expect(keyframe(clip.bones.body?.scale, '0.0')).toBeNull()
    expect(JSON.parse(serializeAnimationDocument(doc))).toEqual(JSON.parse(source))
  })

  it('preserves malformed bones containers and entries', async () => {
    const source = `{
      "format_version": "1.8.0",
      "animations": {
        "animation.opaque_container": { "bones": null },
        "animation.opaque_entry": { "bones": { "body": null, "arm": [1, 2, 3] } }
      }
    }`
    const doc = await parseAnimationDocument(source)
    expect(JSON.parse(serializeAnimationDocument(doc))).toEqual(JSON.parse(source))
  })

  it('preserves malformed animation containers and clip values until edited', async () => {
    const malformedContainer = await parseAnimationDocument(
      '{ "format_version": "1.8.0", "animations": null }'
    )
    expect(malformedContainer.diagnostics?.length).toBeGreaterThan(0)
    expect(JSON.parse(serializeAnimationDocument(malformedContainer))).toEqual({
      format_version: '1.8.0',
      animations: null
    })

    const malformedClip = await parseAnimationDocument(`{
      "format_version": 1,
      "animations": { "animation.bad": null, "animation.good": { "bones": {} } }
    }`)
    expect(JSON.parse(serializeAnimationDocument(malformedClip))).toEqual({
      format_version: 1,
      animations: { 'animation.bad': null, 'animation.good': { bones: {} } }
    })
    const edited = {
      ...malformedClip,
      animations: {
        ...malformedClip.animations,
        'animation.bad': { animation_length: 1, bones: {} }
      }
    }
    expect(JSON.parse(serializeAnimationDocument(edited)).animations['animation.bad']).toEqual({
      animation_length: 1,
      bones: {}
    })

    const imported = mergeAnimationDocuments(
      await parseAnimationDocument('{ "animations": {} }'),
      malformedClip,
      { prefix: 'imported' }
    )
    expect(
      JSON.parse(serializeAnimationDocument(imported)).animations['imported.animation.bad']
    ).toBeNull()
  })

  it('removeKeyframeAt and moveKeyframe preserve opaque keys at other stamps', async () => {
    const doc = await parseAnimationDocument(SAMPLE)
    const clip = doc.animations['animation.cow.walk']!
    const removed = removeKeyframeAt(clip, 0)
    expect(keyframe(removed.bones.body?.rotation, '0.0')).toBeUndefined()
    expect(keyframe(removed.bones.body?.rotation, '0.5')).toBe('query.anim_time * 90')
    expect(keyframe(removed.bones.body?.rotation, '1.0')).toEqual({
      post: [10, 0, 0],
      lerp_mode: 'catmullrom'
    })
    expect(keyframe(removed.bones.leg0?.position, '0.0')).toBeUndefined()

    const moved = moveKeyframe(clip, 0.5, 0.75)
    expect(keyframe(moved.bones.body?.rotation, '0.5')).toBeUndefined()
    expect(keyframe(moved.bones.body?.rotation, '0.75')).toBe('query.anim_time * 90')
    expect(keyframe(moved.bones.body?.rotation, '1.0')).toEqual({
      post: [10, 0, 0],
      lerp_mode: 'catmullrom'
    })
  })

  it.each([
    ['value', [3, 0, 0]],
    ['raw', [3, 0, 0]],
    ['side', { pre: [2, 0, 0], post: [3, 0, 0] }],
    ['format', { post: [2, 0, 0] }]
  ] as const)('keeps adjacent timestamps during a %s edit', (operation, expected) => {
    const clip: AnimationClip = {
      bones: { root: { position: { '0.12': [1, 0, 0], '0.123456': [2, 0, 0] } } }
    }
    const target = [clip, 'root', 0.123456, 'position'] as const
    const edit = {
      value: () => setBoneKeyframeChannelValue(...target, [3, 0, 0]),
      raw: () => setBoneKeyframeChannelRaw(...target, [3, 0, 0]),
      side: () => setBoneKeyframeChannelSide(...target, 'post', [3, 0, 0]),
      format: () => convertBoneKeyframeChannelFormat(...target, 'prepost').clip
    }
    expect(edit[operation]().bones.root?.position).toEqual({
      '0.12': [1, 0, 0],
      '0.123456': expected
    })
  })

  it('materializes a missing channel at the selected time across repeated edits', () => {
    const clip: AnimationClip = { bones: { root: { rotation: { '0.123456': [2, 0, 0] } } } }
    const edit = (value: AnimationClip, x: number) =>
      setBoneKeyframeChannelValue(value, 'root', 0.123456, 'position', [x, 0, 0], {
        materializeStart: true
      })
    const added = edit(clip, 3)
    expect(canMaterializeBoneKeyframeChannel(added, 'root', 0.123456, 'position')).toBe(false)
    expect(edit(added, 4).bones.root?.position).toEqual({
      '0.0': [0, 0, 0],
      '0.123456': [4, 0, 0]
    })
  })

  it('reads the exact key for format changes and protected pose keys', () => {
    const neighbor = [1, 0, 0] as [number, number, number]
    const clip: AnimationClip = {
      bones: { root: { position: { '0.1200005': neighbor, '0.12': [2, 0, 0] } } }
    }
    const converted = convertBoneKeyframeChannelFormat(clip, 'root', 0.12, 'position', 'prepost')
    expect(converted.clip.bones.root?.position).toEqual({
      '0.1200005': neighbor,
      '0.12': { post: [2, 0, 0] }
    })
  })

  it('guards an opaque key even when a nearby vector comes first', async () => {
    const position = { '0.1200005': [1, 0, 0], '0.12': false }
    const doc = await parseAnimationDocument(
      JSON.stringify({ animations: { test: { bones: { root: { position } } } } })
    )
    const result = setBoneKeyframeTransformChannel(
      doc.animations.test!,
      'root',
      0.12,
      'position',
      [3, 0, 0]
    )
    expect(result.clip.bones.root?.position).toEqual(position)
  })

  it('updates the exact event when an earlier key is within the time tolerance', () => {
    const timeline = { '0.1200005': 'neighbor', '0.12': 'old' }
    const clip = setAnimationEvent({ bones: {}, extras: { timeline } }, 'timeline', 0.12, 'new')
    expect(clip.extras?.timeline).toEqual({ '0.1200005': 'neighbor', '0.12': 'new' })
  })

  it('does not replace a neighbor when filling a missing channel at a precise time', () => {
    const clip: AnimationClip = {
      bones: { root: { position: { '0.12': [1, 0, 0] }, rotation: { '0.123456': [2, 0, 0] } } }
    }
    const result = setBoneKeyframeTransformChannel(clip, 'root', 0.123456, 'position', [3, 0, 0])
    expect(result.clip.bones.root?.position).toEqual({
      '0.12': [1, 0, 0],
      '0.123456': [3, 0, 0]
    })
  })

  it('moves a constant channel marker off zero only on the selected bone', () => {
    const clip: AnimationClip = { bones: { body: { rotation: [1, 2, 3] }, head: { scale: 1 } } }
    const moved = moveKeyframe(clip, 0, 0.5, ['body'])
    expect(moved.bones.body?.rotation).toEqual({ '0.5': [1, 2, 3] })
    expect(bonesKeyedAt(moved, 0)).toEqual(['head'])
    expect(bonesKeyedAt(moved, 0.5)).toEqual(['body'])
    expect(moved.animation_length).toBe(0.5)
  })

  it('does not pull a constant along when dragging a distinct marker near zero', () => {
    const clip: AnimationClip = {
      bones: { body: { rotation: [1, 2, 3], position: { '0.0000005': [4, 5, 6] } } }
    }
    const moved = moveKeyframe(clip, 5e-7, 0.5, ['body'])
    expect(moved.bones.body).toEqual({ rotation: [1, 2, 3], position: { '0.5': [4, 5, 6] } })
  })

  it('does not drop the other axes of an imported overflowing vector on drag', async () => {
    const doc = await parseAnimationDocument(
      '{"animations":{"idle":{"bones":{"body":{"rotation":[1e309,2,3]}}}}}'
    )
    const moved = moveKeyframe(doc.animations.idle!, 0, 0.5, ['body'])
    expect(moved.bones.body?.rotation).toEqual([null, 2, 3])
    expect(moved.animation_length).toBeUndefined()
  })

  it('refuses to put a constant marker at a non-finite rounded time', () => {
    const clip: AnimationClip = {
      animation_length: 1e308,
      bones: { body: { rotation: [1, 2, 3] } }
    }
    expect(moveKeyframe(clip, 0, 5e307, ['body'])).toEqual(clip)
  })

  it('keeps the duration if no marker was moved', () => {
    const clip: AnimationClip = { bones: { body: { rotation: [1, 2, 3] } } }
    expect(moveKeyframe(clip, 0, 1, ['body'], { excludeBones: ['body'] })).toEqual(clip)
  })

  it.each(['bone', 'event'])(
    'preserves both %s keys when a drag rounds onto another key',
    track => {
      const clip: AnimationClip = {
        animation_length: 0.132,
        bones:
          track === 'bone' ? { root: { rotation: { '0': [1, 0, 0], '0.13': [2, 0, 0] } } } : {},
        extras: track === 'event' ? { timeline: { '0': 'first', '0.13': 'second' } } : {}
      }
      const moved = moveKeyframe(structuredClone(clip), 0, 0.132)
      expect(moved.bones).toEqual(clip.bones)
      expect(moved.extras).toEqual(clip.extras)
    }
  )

  it.each([null, false, true])(
    'does not replace an unsupported %j key when adding a channel',
    async value => {
      const position = { '0.5': value }
      const doc = await parseAnimationDocument(
        JSON.stringify({
          animations: { test: { bones: { root: { position } } } }
        })
      )
      const clip = doc.animations.test!
      expect.soft(canMaterializeBoneKeyframeChannel(clip, 'root', 0.5, 'position')).toBe(false)
      const result = setBoneKeyframeTransformChannel(clip, 'root', 0.5, 'position', [1, 2, 3])
      expect(result.clip.bones.root?.position).toEqual(position)
    }
  )

  it('does not overwrite an existing destination key during a move', async () => {
    const doc = await parseAnimationDocument(`{
      "format_version": "1.8.0",
      "animations": {
        "animation.collision": {
          "bones": { "body": { "rotation": { "0": [1, 0, 0], "1": [2, 0, 0] } } }
        }
      }
    }`)
    const clip = doc.animations['animation.collision']!
    expect(moveKeyframe(clip, 0, 1).bones.body?.rotation).toEqual({ 0: [1, 0, 0], 1: [2, 0, 0] })
  })

  it('moves and removes Bedrock event stamps with timeline keys', async () => {
    const doc = await parseAnimationDocument(`{
      "format_version": "1.8.0",
      "animations": {
        "animation.events": {
          "sound_effects": { "0.5": { "effect": "step" } },
          "particle_effects": { "0.5": { "effect": "smoke" } },
          "timeline": { "0.5": ["q.foo"] }
        }
      }
    }`)
    const clip = doc.animations['animation.events']!
    const moved = moveKeyframe(clip, 0.5, 1.25)
    expect(moved.extras?.sound_effects).toEqual({ 1.25: { effect: 'step' } })
    expect(moved.extras?.particle_effects).toEqual({ 1.25: { effect: 'smoke' } })
    expect(moved.extras?.timeline).toEqual({ 1.25: ['q.foo'] })
    expect(removeKeyframeAt(moved, 1.25).extras?.timeline).toBeUndefined()
  })

  it('keeps event tracks independent when a subset of bones is edited', async () => {
    const doc = await parseAnimationDocument(`{
      "format_version": "1.8.0",
      "animations": { "animation.scoped": {
        "bones": { "body": { "rotation": { "0.0": [1, 0, 0] } } },
        "timeline": { "1.0": "marker" }
      } }
    }`)
    const clip = doc.animations['animation.scoped']!
    expect(moveKeyframe(clip, 0, 1, ['body']).bones.body?.rotation).toEqual({ 1: [1, 0, 0] })
    expect(moveKeyframe(clip, 0, 1, ['body']).extras?.timeline).toEqual({ '1.0': 'marker' })
    expect(removeKeyframeAt(clip, 0, ['body']).extras?.timeline).toEqual({ '1.0': 'marker' })
  })

  it('removes only the selected bone channel and preserves neighboring data', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.channel_delete": {
        "bones": {
          "root": {
            "position": { "0": [1, 2, 3], "1": [4, 5, 6] },
            "rotation": { "0": [10, 0, 0] },
            "relative_to": { "rotation": "entity" }
          },
          "arm": { "position": { "0": [7, 8, 9] } }
        },
        "timeline": { "0": "keep" },
        "custom": { "keep": true }
      } }
    }`)
    const clip = doc.animations['animation.channel_delete']!
    const removed = removeBoneKeyframeChannelAt(clip, 'root', 0, 'position')
    expect(keyframe(removed.bones.root?.position, '0')).toBeUndefined()
    expect(keyframe(removed.bones.root?.position, '1')).toEqual([4, 5, 6])
    expect(keyframe(removed.bones.root?.rotation, '0')).toEqual([10, 0, 0])
    expect(removed.bones.root?.extras?.relative_to).toEqual({ rotation: 'entity' })
    expect(keyframe(removed.bones.arm?.position, '0')).toEqual([7, 8, 9])
    expect(removed.extras?.timeline).toEqual({ 0: 'keep' })
    expect(removed.extras?.custom).toEqual({ keep: true })
  })

  it('removes a selected channel cluster without touching other lanes or locked members', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.cluster_delete": { "bones": {
        "root": { "position": { "0": [1, 2, 3] }, "rotation": { "0": [4, 5, 6] } },
        "arm": { "position": { "0": [7, 8, 9] } },
        "leg": { "position": { "0": [10, 11, 12] } }
      } } }
    }`)
    const clip = doc.animations['animation.cluster_delete']!
    const removed = removeAnimationChannelClusterAt(clip, 'position', 0, ['root', 'arm', 'leg'], {
      excludeBones: ['leg']
    })
    expect(removed.bones.root?.position).toBeUndefined()
    expect(removed.bones.arm?.position).toBeUndefined()
    expect(keyframe(removed.bones.leg?.position, '0')).toEqual([10, 11, 12])
    expect(keyframe(removed.bones.root?.rotation, '0')).toEqual([4, 5, 6])
  })

  it('preserves opaque channel fields when structured writes target them', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.opaque_channel": {
        "bones": { "root": { "position": null } }
      } }
    }`)
    const clip = doc.animations['animation.opaque_channel']!
    const sideEdit = setBoneKeyframeChannelSide(clip, 'root', 0, 'position', 'post', [1, 2, 3])
    const rawEdit = setBoneKeyframeChannelRaw(clip, 'root', 0, 'position', [4, 5, 6])
    expect(sideEdit).toEqual(clip)
    expect(rawEdit).toEqual(clip)
  })

  it('removes one bone animation entry while preserving other bones and clip extras', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.bone_delete": {
        "bones": {
          "arm": {
            "position": { "0": [1, 2, 3] },
            "relative_to": { "rotation": "entity" }
          },
          "leg": { "rotation": { "0": [4, 5, 6] } }
        },
        "timeline": { "0": "keep" },
        "custom": { "preserve": true }
      } }
    }`)
    const clip = doc.animations['animation.bone_delete']!
    const removed = removeAnimationBoneData(clip, 'arm')
    expect(removed.bones.arm).toBeUndefined()
    expect(removed.bones.leg?.rotation).toEqual({ 0: [4, 5, 6] })
    expect(removed.extras?.timeline).toEqual({ 0: 'keep' })
    expect(removed.extras?.custom).toEqual({ preserve: true })
    expect(clip.bones.arm).toBeDefined()
  })

  it('does not move event tracks when moving a scoped bone key', async () => {
    const doc = await parseAnimationDocument(`{
      "format_version": "1.8.0",
      "animations": { "animation.scoped_events": {
        "bones": { "body": { "rotation": { "0": [1, 0, 0] } } },
        "sound_effects": { "0": { "effect": "step" } }
      } }
    }`)
    const clip = doc.animations['animation.scoped_events']!
    const moved = moveKeyframe(clip, 0, 1, ['body'])
    expect(moved.bones.body?.rotation).toEqual({ 1: [1, 0, 0] })
    expect(moved.extras?.sound_effects).toEqual({ 0: { effect: 'step' } })
  })

  it('edits typed event tracks without rewriting neighboring events', async () => {
    const doc = await parseAnimationDocument(`{
      "format_version": "1.8.0",
      "animations": {
        "animation.events": {
          "sound_effects": { "0.5": { "effect": "step" }, "1.0": { "effect": "land" } },
          "bones": {}
        }
      }
    }`)
    const clip = doc.animations['animation.events']!
    const updated = setAnimationEvent(clip, 'sound_effects', 0.5, { effect: 'jump' })
    expect(updated.extras?.sound_effects).toEqual({
      '0.5': { effect: 'jump' },
      '1.0': { effect: 'land' }
    })
    expect(removeAnimationEvent(updated, 'sound_effects', 0.5).extras?.sound_effects).toEqual({
      '1.0': { effect: 'land' }
    })
  })

  it('rejects a direct event move if its rounded destination is occupied', () => {
    const clip = { bones: {}, extras: { timeline: { '0.5': 'step', '0.13': 'land' } } }
    const result = moveAnimationEvent(clip, 'timeline', 0.5, 0.132)
    expect(result).toEqual({ changed: false, conflict: true, clip })
  })

  it('reports an occupied requested destination even when it rounds back to the source', () => {
    const clip = { bones: {}, extras: { timeline: { '0.13': 'step', '0.132': 'land' } } }
    expect(moveAnimationEvent(clip, 'timeline', 0.13, 0.132)).toEqual({
      changed: false,
      conflict: true,
      clip
    })
  })

  it('moves events without overwriting a destination stamp', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.events": {
        "sound_effects": { "0.5": { "effect": "step" }, "1": { "effect": "land" } },
        "bones": {}
      } }
    }`)
    const clip = doc.animations['animation.events']!
    const conflict = moveAnimationEvent(clip, 'sound_effects', 0.5, 1)
    expect(conflict.conflict).toBe(true)
    expect(conflict.clip.extras?.sound_effects).toEqual(clip.extras?.sound_effects)

    const moved = moveAnimationEvent(clip, 'sound_effects', 0.5, 0.75)
    expect(moved.changed).toBe(true)
    expect(moved.clip.extras?.sound_effects).toEqual({
      0.75: { effect: 'step' },
      1: { effect: 'land' }
    })
  })

  it('renames loaded animation channels without changing their values', async () => {
    const doc = await parseAnimationDocument(SAMPLE)
    const next = renameBoneInAnimationDocument(doc, 'body', 'torso')
    expect(next.animations['animation.cow.walk']?.bones.torso?.extras?.relative_to).toEqual({
      rotation: 'entity'
    })
    expect(next.animations['animation.cow.walk']?.bones.body).toBeUndefined()
    expect(doc.animations['animation.cow.walk']?.bones.body).toBeDefined()
  })

  it('refuses a bone rename that would overwrite an existing orphan channel', async () => {
    const doc = await parseAnimationDocument(`{
      "format_version": "1.8.0",
      "animations": { "animation.test": { "bones": {
        "old": { "rotation": { "0": [1, 0, 0] } },
        "new": { "rotation": { "0": [2, 0, 0] } }
      } } }
    }`)
    expect(animationBoneRenameCollides(doc, 'old', 'new')).toBe(true)
    expect(
      renameBoneInAnimationDocument(doc, 'old', 'new').animations['animation.test']?.bones
    ).toHaveProperty('old')
  })

  it('imports clips with a source prefix and suffixes duplicate identifiers', async () => {
    const target = await parseAnimationDocument(
      '{ "animations": { "animation.walk": { "bones": {} } } }'
    )
    const incoming = await parseAnimationDocument(
      '{ "animations": { "animation.walk": { "bones": {} }, "animation.jump": { "bones": {} } } }'
    )
    const next = mergeAnimationDocuments(target, incoming, { prefix: 'wrench' })
    expect(Object.keys(next.animations)).toEqual([
      'animation.walk',
      'wrench.animation.walk',
      'wrench.animation.jump'
    ])
    expect(
      mergeAnimationDocuments(next, incoming, { prefix: 'wrench' }).animations[
        'wrench.animation.walk_2'
      ]
    ).toBeDefined()
  })

  it('getBoneKeyframeValues reads vector channels only', async () => {
    const doc = await parseAnimationDocument(SAMPLE)
    const clip = doc.animations['animation.cow.walk']!
    expect(getBoneKeyframeValues(clip, 'body', 0)).toEqual({
      position: null,
      rotation: [0, 0, 0],
      scale: null
    })
    expect(getBoneKeyframeValues(clip, 'body', 0.5).rotation).toBeNull()
    expect(getBoneKeyframeValues(clip, 'body', 1).rotation).toBeNull()
  })

  it('promotes numeric scalar keys to editable uniform vectors', async () => {
    const doc = await parseAnimationDocument(
      JSON.stringify({
        animations: {
          'animation.scalar': {
            bones: { body: { scale: { 0.5: 2 } } }
          }
        }
      })
    )
    const clip = doc.animations['animation.scalar']!
    expect(getBoneKeyframeValues(clip, 'body', 0.5).scale).toEqual([2, 2, 2])
  })

  it('bonesKeyedAt and getBoneKeyframeDelta report keyed bones and deltas', async () => {
    const doc = await parseAnimationDocument(SAMPLE)
    const clip = doc.animations['animation.cow.walk']!
    expect(bonesKeyedAt(clip, 0).sort()).toEqual(['body', 'leg0'])
    expect(bonesKeyedAt(clip, 0.5)).toEqual(['body'])
    const delta = getBoneKeyframeDelta(clip, 'body', 0)
    expect(delta.previousTime).toBeNull()
    expect(delta.rotation).toEqual([0, 0, 0])
  })

  it('getBoneKeyframeChannelDetail and evaluateKeyframePreview handle Molang', async () => {
    const doc = await parseAnimationDocument(SAMPLE)
    const clip = doc.animations['animation.cow.walk']!
    const detail = getBoneKeyframeChannelDetail(clip, 'body', 0.5)
    expect(detail.rotation.kind).toBe('molang')
    expect(detail.rotation.molang).toBe('query.anim_time * 90')
    const evaluated = evaluateKeyframePreview(detail.rotation.molang, 0.5)
    expect(evaluated?.[0]).toBeCloseTo(45, 5)
    const obj = getBoneKeyframeChannelDetail(clip, 'body', 1)
    expect(obj.rotation.kind).toBe('object')
    expect(obj.rotation.object?.lerp_mode).toBe('catmullrom')
  })

  it('reads, writes, and converts simple values without forcing pre/post objects', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.formats": { "bones": { "root": {
        "position": { "0.5": [1, 2, 3] },
        "rotation": { "0.5": { "pre": [4, 5, 6], "post": [7, 8, 9], "lerp_mode": "catmullrom", "custom": true } },
        "scale": { "0.5": { "post": { "unsupported": true } } }
      } } } }
    }`)
    const clip = doc.animations['animation.formats']!
    const changed = setBoneKeyframeChannelValue(clip, 'root', 0.5, 'position', [9, 8, 7])
    expect(keyframe(changed.bones.root?.position, '0.5')).toEqual([9, 8, 7])

    const delayedMolang = setBoneKeyframeChannelValue(
      clip,
      'root',
      0.75,
      'position',
      'query.anim_time * 2',
      { materializeStart: true }
    )
    expect(keyframe(delayedMolang.bones.root?.position, '0.0')).toEqual([0, 0, 0])
    expect(keyframe(delayedMolang.bones.root?.position, '0.75')).toBe('query.anim_time * 2')

    const prepost = convertBoneKeyframeChannelFormat(changed, 'root', 0.5, 'position', 'prepost')
    expect(prepost.blockedReason).toBeNull()
    expect(keyframe(prepost.clip.bones.root?.position, '0.5')).toEqual({ post: [9, 8, 7] })

    const simple = convertBoneKeyframeChannelFormat(clip, 'root', 0.5, 'rotation', 'simple')
    expect(simple.destructive).toBe(true)
    expect(keyframe(simple.clip.bones.root?.rotation, '0.5')).toEqual([7, 8, 9])

    const blocked = convertBoneKeyframeChannelFormat(clip, 'root', 0.5, 'scale', 'simple')
    expect(blocked.changed).toBe(false)
    expect(blocked.blockedReason).toContain('unsupported')
  })

  it('reads pre/post values with Bedrock fallback semantics', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.sides": { "bones": { "root": {
        "rotation": { "0": { "pre": [1, 2, 3], "post": [4, 5, 6], "lerp_mode": "catmullrom", "custom": true } },
        "position": { "0": [7, 8, 9] }
      } } } }
    }`)
    const clip = doc.animations['animation.sides']!
    expect(getBoneKeyframeSideDetail(clip, 'root', 0, 'rotation', 'pre')).toMatchObject({
      kind: 'vector',
      components: [1, 2, 3],
      inherited: false
    })
    expect(getBoneKeyframeSideDetail(clip, 'root', 0, 'position', 'pre')).toMatchObject({
      kind: 'vector',
      components: [7, 8, 9],
      inherited: true
    })
    expect(getBoneKeyframeSideDetail(clip, 'root', 0, 'rotation', 'post')).toMatchObject({
      components: [4, 5, 6],
      inherited: false
    })
  })

  it('promotes plain keys to explicit pre/post values without dropping authored fields', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.promote": { "bones": { "root": {
        "position": { "0": [1, 2, 3] },
        "rotation": { "0": { "post": [4, 5, 6], "lerp_mode": "catmullrom", "custom": true } }
      } } } }
    }`)
    const clip = doc.animations['animation.promote']!
    const withPre = setBoneKeyframeChannelSide(clip, 'root', 0, 'position', 'pre', [9, 8, 7])
    expect(keyframe(withPre.bones.root?.position, '0')).toEqual({
      pre: [9, 8, 7],
      post: [1, 2, 3]
    })
    const withPost = setBoneKeyframeChannelSide(clip, 'root', 0, 'rotation', 'post', [6, 5, 4])
    expect(keyframe(withPost.bones.root?.rotation, '0')).toEqual({
      post: [6, 5, 4],
      lerp_mode: 'catmullrom',
      custom: true
    })
  })

  it('supports Molang, missing sides, opaque values, and serialization after side edits', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.side_kinds": { "bones": { "root": {
        "position": { "0.5": "query.anim_time * 2" },
        "rotation": { "1": { "post": "query.foo", "custom": { "keep": true } } },
        "scale": {
          "2": { "post": { "unsupported": true }, "custom": true },
          "3": { "unsupported": true }
        }
      } } } }
    }`)
    const clip = doc.animations['animation.side_kinds']!
    expect(getBoneKeyframeSideDetail(clip, 'root', 0.5, 'position', 'pre')).toMatchObject({
      kind: 'molang',
      molang: 'query.anim_time * 2',
      inherited: true
    })
    expect(getBoneKeyframeSideDetail(clip, 'root', 1, 'rotation', 'pre')).toMatchObject({
      kind: 'molang',
      molang: 'query.foo',
      inherited: true
    })
    expect(getBoneKeyframeSideDetail(clip, 'root', 3, 'scale', 'post')).toMatchObject({
      kind: 'missing',
      inherited: false
    })
    expect(getBoneKeyframeSideDetail(clip, 'root', 2, 'scale', 'post')).toMatchObject({
      kind: 'opaque',
      raw: { unsupported: true }
    })

    const next = setBoneKeyframeChannelSide(clip, 'root', 0.5, 'position', 'post', [1, 2, 3])
    expect(keyframe(next.bones.root?.position, '0.5')).toEqual({
      pre: 'query.anim_time * 2',
      post: [1, 2, 3]
    })
    expect(keyframe(next.bones.root?.scale, '2')).toEqual({
      post: { unsupported: true },
      custom: true
    })
    const roundTrip = await parseAnimationDocument(
      serializeAnimationDocument({ ...doc, animations: { 'animation.side_kinds': next } })
    )
    expect(roundTrip.animations['animation.side_kinds']?.bones.root?.position).toEqual(
      next.bones.root?.position
    )
  })

  it('only materializes genuinely missing, editable channels', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.materialize": { "bones": {
        "root": {
          "rotation": { "0.5": [0, 10, 0] },
          "scale": { "0.5": { "post": [1, 1, 1], "custom": true } }
        },
        "locked": { "rotation": { "0.5": [0, 0, 0] } }
      } } }
    }`)
    const clip = doc.animations['animation.materialize']!
    expect(canMaterializeBoneKeyframeChannel(clip, 'root', 0.5, 'position')).toBe(true)
    expect(canMaterializeBoneKeyframeChannel(clip, 'root', 0.5, 'rotation')).toBe(false)
    expect(canMaterializeBoneKeyframeChannel(clip, 'root', 0.5, 'scale')).toBe(false)
    expect(canMaterializeBoneKeyframeChannel(clip, 'locked', 0.5, 'position', true)).toBe(false)

    const malformed = {
      ...clip,
      rawBoneValues: { locked: null }
    }
    expect(canMaterializeBoneKeyframeChannel(malformed, 'locked', 0.5, 'position')).toBe(false)
    const malformedChannel = {
      ...clip,
      bones: {
        ...clip.bones,
        root: { ...clip.bones.root, extras: { position: { unsupported: true } } }
      }
    }
    expect(canMaterializeBoneKeyframeChannel(malformedChannel, 'root', 0.5, 'position')).toBe(false)

    const materialized = setBoneKeyframeChannelSide(
      clip,
      'root',
      0.5,
      'position',
      'post',
      [2, 3, 4]
    )
    expect(keyframe(materialized.bones.root?.position, '0.5')).toEqual({ post: [2, 3, 4] })
    expect(keyframe(materialized.bones.root?.rotation, '0.5')).toEqual([0, 10, 0])
    expect(keyframe(materialized.bones.root?.scale, '0.5')).toEqual({
      post: [1, 1, 1],
      custom: true
    })
  })

  it('preserves constant Molang vector channels for the viewer', async () => {
    const source = `{
      "format_version": "1.8.0",
      "animations": {
        "animation.worms.wiggle": {
          "loop": true,
          "animation_length": 1.44,
          "bones": {
            "bone": {
              "rotation": ["Math.sin(query.anim_time*300)*-15", 0, 0],
              "scale": ["1+Math.sin(query.anim_time*150)*0.125", "1-Math.sin(query.anim_time*150)*0.125", "1+Math.sin(query.anim_time*150)*0.125"]
            },
            "skull": {
              "rotation": ["math.sin(query.anim_time*500+90)*25", 0, 0],
              "position": [0, -0.1, 0]
            }
          }
        }
      }
    }`
    const doc = await parseAnimationDocument(source)
    const clip = doc.animations['animation.worms.wiggle']!
    expect(clip.bones.bone?.rotation).toEqual(['Math.sin(query.anim_time*300)*-15', 0, 0])
    const scale = clip.bones.bone?.scale
    expect(Array.isArray(scale) ? scale[0] : undefined).toBe(
      '1+Math.sin(query.anim_time*150)*0.125'
    )
    expect(clip.bones.skull?.position).toEqual([0, -0.1, 0])

    const viewer = toViewerAnimationClips(doc)['animation.worms.wiggle'] as {
      bones: Record<string, Record<string, unknown>>
    }
    expect(viewer.bones.bone?.rotation).toEqual(['Math.sin(query.anim_time*300)*-15', 0, 0])
    expect(viewer.bones.bone?.scale).toEqual([
      '1+Math.sin(query.anim_time*150)*0.125',
      '1-Math.sin(query.anim_time*150)*0.125',
      '1+Math.sin(query.anim_time*150)*0.125'
    ])
    expect(viewer.bones.skull?.rotation).toEqual(['math.sin(query.anim_time*500+90)*25', 0, 0])
  })

  it('writes preview transforms to one channel while preserving authored formats', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.preview": { "animation_length": 1, "bones": {
        "root": {
          "position": { "0.5": [0, 0, 0] },
          "rotation": { "0.5": { "pre": [1, 2, 3], "post": [4, 5, 6], "lerp_mode": "catmullrom", "custom": true } },
          "scale": { "0.5": { "unsupported": true } }
        }
      } } }
    }`)
    const clip = doc.animations['animation.preview']!

    const position = setBoneKeyframeTransformChannel(clip, 'root', 0.5, 'position', [7, 8, 9])
    expect(position.changed).toBe(true)
    expect(keyframe(position.clip.bones.root?.position, '0.5')).toEqual([7, 8, 9])
    expect(keyframe(position.clip.bones.root?.rotation, '0.5')).toEqual({
      pre: [1, 2, 3],
      post: [4, 5, 6],
      lerp_mode: 'catmullrom',
      custom: true
    })

    const rotation = setBoneKeyframeTransformChannel(
      position.clip,
      'root',
      0.5,
      'rotation',
      [10, 20, 30]
    )
    expect(rotation.changed).toBe(true)
    expect(keyframe(rotation.clip.bones.root?.rotation, '0.5')).toEqual({
      pre: [1, 2, 3],
      post: [10, 20, 30],
      lerp_mode: 'catmullrom',
      custom: true
    })

    const scale = setBoneKeyframeTransformChannel(rotation.clip, 'root', 0.5, 'scale', [2, 2, 2])
    expect(scale.changed).toBe(false)
    expect(scale.blockedReason).toBeTruthy()
    expect(keyframe(scale.clip.bones.root?.scale, '0.5')).toEqual({ unsupported: true })

    const created = setBoneKeyframeTransformChannel(clip, 'root', 0.75, 'scale', [2, 3, 4])
    expect(created.changed).toBe(true)
    expect(keyframe(created.clip.bones.root?.scale, '0.75')).toEqual([2, 3, 4])
  })

  it('materializes a neutral Bedrock start key for delayed channel edits', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.delayed": { "animation_length": 1, "bones": {} } }
    }`)
    const clip = doc.animations['animation.delayed']!

    const position = setBoneKeyframeTransformChannel(clip, 'root', 0.5, 'position', [0, 2, 0], {
      materializeStart: true
    })
    expect(keyframe(position.clip.bones.root?.position, '0.0')).toEqual([0, 0, 0])
    expect(keyframe(position.clip.bones.root?.position, '0.5')).toEqual([0, 2, 0])
    expect(position.clip.bones.root?.rotation).toBeUndefined()
    expect(position.clip.bones.root?.scale).toBeUndefined()

    const rotation = setBoneKeyframeTransformChannel(
      position.clip,
      'root',
      0.5,
      'rotation',
      [10, 20, 30],
      { materializeStart: true }
    )
    expect(rotation.clip.bones.root?.position).toEqual(position.clip.bones.root?.position)
    expect(keyframe(rotation.clip.bones.root?.rotation, '0.0')).toEqual([0, 0, 0])
    expect(keyframe(rotation.clip.bones.root?.rotation, '0.5')).toEqual([10, 20, 30])
    expect(rotation.clip.bones.root?.scale).toBeUndefined()

    const scale = setBoneKeyframeTransformChannel(rotation.clip, 'root', 0.5, 'scale', [2, 1, 1], {
      materializeStart: true
    })
    expect(keyframe(scale.clip.bones.root?.scale, '0.0')).toEqual([1, 1, 1])
    expect(keyframe(scale.clip.bones.root?.scale, '0.5')).toEqual([2, 1, 1])
  })

  it('preserves pre/post metadata while adding a neutral start key', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.prepost_start": { "bones": { "root": {
        "position": { "0.5": {
          "pre": [1, 2, 3],
          "post": [4, 5, 6],
          "lerp_mode": "catmullrom",
          "custom": { "keep": true }
        } }
      } } } }
    }`)
    const clip = doc.animations['animation.prepost_start']!
    const result = setBoneKeyframeTransformChannel(clip, 'root', 0.5, 'position', [7, 8, 9], {
      materializeStart: true
    })

    expect(keyframe(result.clip.bones.root?.position, '0.0')).toEqual([0, 0, 0])
    expect(keyframe(result.clip.bones.root?.position, '0.5')).toEqual({
      pre: [1, 2, 3],
      post: [7, 8, 9],
      lerp_mode: 'catmullrom',
      custom: { keep: true }
    })
  })

  it('writes delayed pose insertion to only the requested channel', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.channel_insert": { "bones": {} } }
    }`)
    const clip = doc.animations['animation.channel_insert']!
    const { clip: next } = setPoseKeyframesWithResult(
      clip,
      0.75,
      {
        root: {
          position: [4, 5, 6],
          rotation: [10, 20, 30],
          scale: [2, 2, 2]
        }
      },
      {
        channels: ['rotation'],
        materializeStart: true
      }
    )

    expect(next.bones.root?.position).toBeUndefined()
    expect(next.bones.root?.scale).toBeUndefined()
    expect(keyframe(next.bones.root?.rotation, '0.0')).toEqual([0, 0, 0])
    expect(keyframe(next.bones.root?.rotation, '0.75')).toEqual([10, 20, 30])
  })

  it('does not materialize a start key for blocked opaque channels', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.opaque_start": { "bones": { "root": {
        "scale": { "0.5": { "post": { "unsupported": true } } }
      } } } }
    }`)
    const clip = doc.animations['animation.opaque_start']!
    const result = setBoneKeyframeTransformChannel(clip, 'root', 0.5, 'scale', [2, 2, 2], {
      materializeStart: true
    })

    expect(result.changed).toBe(false)
    expect(result.blockedReason).toContain('unsupported')
    expect(result.clip.bones.root?.scale).toEqual({
      0.5: { post: { unsupported: true } }
    })

    const locked = setBoneKeyframeTransformChannel(clip, 'root', 0.5, 'position', [1, 2, 3], {
      materializeStart: true,
      locked: true
    })
    expect(locked.changed).toBe(false)
    expect(locked.blockedReason).toContain('locked')
    expect(locked.clip.bones.root?.position).toBeUndefined()
  })

  it('reports blocked pose writes without mutating or manufacturing a change', async () => {
    const doc = await parseAnimationDocument(`{
      "animations": { "animation.blocked_pose": { "bones": { "root": {
        "rotation": { "0.5": { "post": { "unsupported": true } } }
      } } } }
    }`)
    const clip = doc.animations['animation.blocked_pose']!
    const result = setPoseKeyframesWithResult(
      clip,
      0.5,
      {
        root: {
          position: [1, 2, 3],
          rotation: [10, 20, 30],
          scale: [1, 1, 1]
        }
      },
      {
        channels: ['rotation'],
        materializeStart: true
      }
    )

    expect(result.changed).toBe(false)
    expect(result.blockedReason).toContain('root rotation')
    expect(result.clip).toEqual(clip)
  })
})

describe('keyframe clipboard', () => {
  const clip = (): AnimationClip => ({
    bones: {
      head: {
        rotation: { '0.0': [0, 0, 0], '0.5': [10, 0, 0] },
        position: { '0.5': 'math.sin(q.anim_time) * 2' }
      },
      body: { scale: { '0.5': { pre: [1, 1, 1], post: [2, 2, 2] } } }
    }
  })

  it('copies every channel keyed at the time, raw', () => {
    expect(copyKeyframes(clip(), ['head', 'body'], 0.5)).toEqual({
      head: { rotation: [10, 0, 0], position: 'math.sin(q.anim_time) * 2' },
      body: { scale: { pre: [1, 1, 1], post: [2, 2, 2] } }
    })
    expect(copyKeyframes(clip(), ['head'], 0.25)).toBeNull()
  })

  it('pastes at a new time and can retarget a single bone', () => {
    const source = clip()
    const copied = copyKeyframes(source, ['head'], 0.5)!
    const pasted = pasteKeyframes(source, copied, 1, { target: 'body' })
    expect(pasted.bones.body?.rotation).toMatchObject({ 1: [10, 0, 0] })
    expect(pasted.bones.body?.position).toMatchObject({ 1: 'math.sin(q.anim_time) * 2' })
    expect(pasted.animation_length).toBe(1)
    // The source clip is untouched.
    expect(source.bones.body?.rotation).toBeUndefined()
  })

  it('skips locked bones', () => {
    const copied = copyKeyframes(clip(), ['head', 'body'], 0.5)!
    const pasted = pasteKeyframes(clip(), copied, 1, { lockedBones: ['body'] })
    expect(Object.keys(pasted.bones.body?.scale as object)).toEqual(['0.5'])
    expect(pasted.bones.head?.rotation).toMatchObject({ 1: [10, 0, 0] })
  })
})

it('shares untouched bones, channels and keys when editing a vector', () => {
  const keys = { '0': [1, 2, 3], '1': [4, 5, 6] }
  const clip: AnimationClip = {
    bones: { arm: { position: keys, scale: keys }, head: { rotation: keys } }
  }
  const next = setBoneKeyframeChannelValue(clip, 'arm', 0, 'position', [2, 3, 4])
  expect(next.bones.head).toBe(clip.bones.head)
  expect(next.bones.arm!.scale).toBe(keys)
  expect((next.bones.arm!.position as typeof keys)['1']).toBe(keys['1'])
  expect(keys['0']).toEqual([1, 2, 3])
})
