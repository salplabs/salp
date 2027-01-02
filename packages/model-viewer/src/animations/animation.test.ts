import { collectEvents } from '../../test/collectEvents'
import { describe, expect, it, vi } from 'vite-plus/test'

import { Animation } from './animation'
import type { Animator } from './animator'
import type { ISingleAnimation } from '../schema/animation'
import { mockBone } from '../../test/mockBone'
function mockAnimator(bones: string[] = ['body', 'torso', 'head'], yaw = 0) {
  const map = new Map(bones.map(name => [name, mockBone()]))
  const resetToBindPose = vi.fn(() => {
    for (const bone of map.values()) {
      bone.rotation.set(...bone.userData.defaultRotation)
      bone.position.set(...bone.userData.defaultPosition)
      bone.scale.set(1, 1, 1)
    }
  })
  return {
    getModel: () => ({
      getBoneMap: () => map,
      getGroup: () => ({ rotation: { y: yaw } })
    }),
    particleRuntimeFor: () => undefined,
    resetToBindPose,
    _bones: map
  } as unknown as Animator & {
    resetToBindPose: ReturnType<typeof vi.fn>
    _bones: Map<string, ReturnType<typeof mockBone>>
  }
}

describe('Animation playback', () => {
  it('loads versioned clocks, delays, weights, channels and event scripts without changing source', () => {
    const wrapped = (expression: string) => ({ expression, version: 12 })
    const data: ISingleAnimation = {
      animation_length: 2,
      start_delay: wrapped('0.1'),
      anim_time_update: wrapped('query.anim_time + query.delta_time * 2'),
      blend_weight: wrapped('0.5'),
      bones: { root: { position: [wrapped('2'), 0, 0] } },
      sound_effects: { '0': { effect: 'step', pre_effect_script: wrapped('v.sound = 1') } }
    }
    const original = JSON.stringify(data)
    const animator = mockAnimator(['root'])
    const animation = new Animation(animator, data)
    const execute = vi.spyOn(animation, 'executeMolang')
    animation.play()
    animation.tick({ deltaSeconds: 0.2 })
    expect(animation.currentTime).toBeCloseTo(0.2)
    expect(animator.getModel().getBoneMap().get('root')!.position.x).toBeCloseTo(-1)
    expect(execute).toHaveBeenCalledWith('v.sound = 1')
    expect(animation.sampleChannel('root', 'position', [0, 1])).toEqual([
      [2, 0, 0],
      [2, 0, 0]
    ])
    expect(JSON.stringify(data)).toBe(original)
  })
  it('advances charge-style anim_time_update that depends on modified_move_speed', () => {
    const animator = mockAnimator()
    const data: ISingleAnimation = {
      loop: true,
      animation_length: 0.64,
      anim_time_update: 'query.anim_time + query.delta_time*(q.modified_move_speed*0.8)',
      bones: {
        body: {
          rotation: {
            '0.0': [0, 0, 0],
            '0.64': [10, 0, 0]
          }
        }
      }
    }
    const animation = new Animation(animator, data)
    animation.play()

    animation.tick({ deltaSeconds: 0.2 })
    expect(animation.currentTime).toBeGreaterThan(0.1)
    expect(animation.currentTime).toBeLessThan(0.5)

    animation.tick({ deltaSeconds: 0.2 })
    expect(animation.currentTime).toBeGreaterThan(0.25)
  })

  it('drives bones whose names differ only in case, as the game does', () => {
    const animator = mockAnimator(['upperBodyParts0'])
    const animation = new Animation(animator, {
      loop: true,
      bones: { upperbodyparts0: { position: [9, 2, 0] } }
    } as ISingleAnimation)
    animation.tick({ sampleOnly: true })
    expect(animator._bones.get('upperBodyParts0')!._position[0]).not.toBe(0)
    expect(animation.sampleTransformsAt(0).get('upperBodyParts0')?.position).toEqual([-9, 2, 0])
  })

  it('keeps distinct channels when track names resolve to the same bone', () => {
    const animation = new Animation(mockAnimator(['Body']), {
      bones: { Body: { position: [1, 2, 3] }, body: { rotation: [5, 0, 0] } }
    })
    const ghost = animation.sampleTransformsAt(0).get('Body')
    expect(ghost?.position).toEqual([-1, 2, 3])
    expect(ghost?.rotation?.[0]).toBe(-5)
  })

  it.each([false, true])('composes case variants like live playback (override %s)', override => {
    const animation = new Animation(mockAnimator(['Body']), {
      override_previous_animation: override,
      bones: {
        Body: { position: [0, 5, 0], rotation: [5, 0, 0], scale: [2, 1, 1] },
        body: { position: [0, 0, 0], scale: [3, 1, 1] }
      }
    })
    const ghost = animation.sampleTransformsAt(0).get('Body')
    expect(ghost?.position?.[1]).toBe(override ? 0 : 5)
    expect(ghost?.rotation?.[0]).toBe(override ? undefined : -5)
    expect(ghost?.scale?.[0]).toBe(override ? 3 : 4)
  })

  it('keeps playing newly crossed endpoints with a fast local clock', () => {
    const clip = new Animation(mockAnimator(), {
      loop: true,
      animation_length: 0.1,
      anim_time_update: 'q.anim_time + q.delta_time * 2',
      timeline: { '0.1': 'end' }
    })
    const events = collectEvents(clip.getAnimator())
    clip.play()
    for (let frame = 0; frame < 10; frame++) {
      clip.tick({ deltaSeconds: 0.1 })
      expect(events.timeline.splice(0)).toEqual(['end'])
    }
  })

  it("reads `this` as the bind value the model reports for each channel's axis", () => {
    const animator = mockAnimator(['leg0'])
    // A legacy-format model reports its pivot in the legacy frame (y down from 24).
    const model = Object.assign(animator.getModel(), {
      getBoneBindPose: () => ({ position: [-2.5, -16, 7], rotation: [30, 0, 0] })
    })
    animator.getModel = () => model
    // The wolf's setup clip: every axis lands back on the bone's own pivot.
    const animation = new Animation(animator, {
      loop: true,
      bones: {
        leg0: {
          position: ['-2.5 - this', '-16 - this', '7 - this'],
          rotation: ['90 - this', 0, 0],
          scale: ['this+1', 1, 1]
        }
      }
    } as ISingleAnimation)
    animation.tick({ sampleOnly: true })
    const bone = animator._bones.get('leg0')!
    expect(bone._position.map(value => Math.abs(value))).toEqual([0, 0, 0])
    // 90 - 30, negated into the viewer basis.
    expect(bone._rotation[0]).toBeCloseTo((-60 * Math.PI) / 180)
    const ghost = animation.sampleTransformsAt(0).get('leg0')
    expect(ghost?.rotation?.[0]).toBeCloseTo(-60)
    expect(ghost?.position?.map(Math.abs)).toEqual([0, 0, 0])
    expect(ghost?.scale).toEqual([2, 1, 1])
  })

  it('takes a missing animation_length from the last keyframe, and counts a loop as played through', () => {
    const animator = mockAnimator()
    const once = new Animation(animator, {
      bones: { body: { rotation: { '0.0': [0, 0, 0], '0.5': [10, 0, 0] } } }
    })
    expect(once.length).toBe(0.5)
    once.play()
    once.tick({ deltaSeconds: 0.6 })
    expect(once.finished).toBe(true)
    expect(once.playedThrough).toBe(true)

    const loop = new Animation(animator, {
      loop: true,
      animation_length: 0.5,
      bones: { body: { rotation: [0, 0, 0] } }
    })
    loop.play()
    loop.tick({ deltaSeconds: 0.3 })
    expect(loop.playedThrough).toBe(false)
    loop.tick({ deltaSeconds: 0.3 })
    expect(loop.playedThrough).toBe(true)
    // A looping clip never stops, so it is never finished.
    expect(loop.finished).toBe(false)
    loop.rewind()
    expect(loop.playedThrough).toBe(false)
    expect(loop.currentTime).toBe(0)
  })

  it('holds still for thumbnails: walk cycles read no movement', () => {
    const animator = mockAnimator(['leg'])
    const animation = new Animation(animator, {
      loop: true,
      bones: { leg: { rotation: ['math.cos(0) * 80 * query.modified_move_speed', 0, 0] } }
    } as ISingleAnimation)
    animation.holdStill()
    animation.tick({ sampleOnly: true })
    expect(animator._bones.get('leg')!._rotation[0]).toBeCloseTo(0)
  })

  it('evaluates molang components inside keyframe vectors', () => {
    const animator = mockAnimator(['torso'])
    const data: ISingleAnimation = {
      loop: true,
      animation_length: 1,
      bones: {
        torso: {
          rotation: {
            '0.0': [0, 0, 0],
            '1.0': ['10+math.sin(query.anim_time*0)*0', 0, 0]
          }
        }
      }
    }
    const animation = new Animation(animator, data)
    animation.seek(1)
    animation.tick({ sampleOnly: true })
    const bone = animator._bones.get('torso')!
    // Bedrock X rotation is negated into the right-handed viewer basis.
    expect(bone._rotation[0]).toBeCloseTo(-Math.PI / 18, 5)
  })

  function playTorsoClip(loop: false | 'hold_on_last_frame') {
    const animator = mockAnimator(['torso'])
    const data: ISingleAnimation = {
      loop,
      animation_length: 0.2,
      bones: {
        torso: {
          rotation: {
            '0.0': [0, 0, 0],
            '0.2': [90, 0, 0]
          }
        }
      }
    }
    const animation = new Animation(animator, data)
    animation.play()
    return { animator, animation }
  }
  it('stops and resets time when a once clip finishes (without clearing other clips)', () => {
    const { animator, animation } = playTorsoClip(false)
    animation.tick({ deltaSeconds: 0.25 })

    expect(animation.running).toBe(false)
    expect(animation.currentTime).toBe(0)
    expect(animator.resetToBindPose).not.toHaveBeenCalled()
    // Play again restarts the once clip.
    animation.play()
    expect(animation.running).toBe(true)
  })

  it('holds the last frame for hold_on_last_frame clips', () => {
    const { animator, animation } = playTorsoClip('hold_on_last_frame')
    animation.tick({ deltaSeconds: 0.25 })

    expect(animation.running).toBe(false)
    expect(animation.currentTime).toBe(0.2)
    const bone = animator._bones.get('torso')!
    expect(bone._rotation[0]).toBeCloseTo(-Math.PI / 2, 5)
  })

  it('keeps the overshoot in the pose and consumes every crossed loop in order', () => {
    const animator = mockAnimator(['body'])
    const clip = new Animation(animator, {
      loop: true,
      animation_length: 1,
      bones: { body: { position: [0, 'q.anim_time', 0] } },
      sound_effects: { '0.05': { effect: 'start' }, '1': { effect: 'end' } }
    })
    const events = collectEvents(clip.getAnimator())
    clip.seek(0.9)
    clip.play()
    clip.tick({ deltaSeconds: 0.2 })
    expect(clip.currentTime).toBeCloseTo(0.1)
    expect(animator._bones.get('body')!._position[1]).toBeCloseTo(0.1)
    expect(events.sounds.splice(0)).toEqual(['end', 'start'])
    clip.tick({ deltaSeconds: 2.2 })
    expect(clip.currentTime).toBeCloseTo(0.3)
    expect(events.sounds.splice(0)).toEqual(['end', 'start', 'end', 'start'])
  })

  it('does not repeat an absolute endpoint just short of an exact second', () => {
    const clip = new Animation(mockAnimator(), {
      loop: true,
      animation_length: 1,
      anim_time_update: '0.9999999999999999',
      timeline: { '1': 'end' }
    })
    const events = collectEvents(clip.getAnimator())
    clip.play()
    clip.tick({ deltaSeconds: 0.1 })
    clip.tick({ deltaSeconds: 0.1 })
    expect(events.timeline).toEqual(['end'])
  })

  it('fires events at an exact decimal remainder', () => {
    const clip = new Animation(mockAnimator(), {
      loop: true,
      animation_length: 0.2,
      timeline: { '0.1': 'mark' },
      particle_effects: { '0.1': { effect: 'dust' } }
    })
    const events = collectEvents(clip.getAnimator())
    clip.play()
    clip.tick({ deltaSeconds: 0.3 })
    expect(events.timeline).toEqual(['mark', 'mark'])
    expect(events.particles).toEqual(['dust', 'dust'])
  })

  it('reaches the endpoint after ten decimal steps', () => {
    const clip = new Animation(mockAnimator(), {
      loop: true,
      animation_length: 1,
      timeline: { '1': 'end' }
    })
    const events = collectEvents(clip.getAnimator())
    clip.play()
    for (let frame = 0; frame < 10; frame++) clip.tick({ deltaSeconds: 0.1 })
    expect(events.timeline.splice(0)).toEqual(['end'])
    expect(clip.currentTime).toBe(0)
  })

  it('does not cross an extra loop after an exact multiple of a decimal length', () => {
    const clip = new Animation(mockAnimator(), {
      loop: true,
      animation_length: 0.1,
      timeline: { '0.05': 'mid', '0.1': 'end' }
    })
    const events = collectEvents(clip.getAnimator())
    clip.play()
    clip.tick({ deltaSeconds: 0.5 })
    clip.tick({ deltaSeconds: 0.01 })
    expect(events.timeline).toEqual(Array(5).fill(['mid', 'end']).flat())
    expect(clip.currentTime).toBeCloseTo(0.01)
  })

  it('evaluates a loop delay with the clock at the start of the new cycle', () => {
    const clip = new Animation(mockAnimator(), {
      loop: true,
      animation_length: 1,
      loop_delay: 'q.anim_time'
    })
    clip.play()
    clip.tick({ deltaSeconds: 1 })
    clip.tick({ deltaSeconds: 0.25 })
    expect(clip.currentTime).toBeCloseTo(0.25)
  })

  it('limits event replay to the latest 64 crossed cycles without losing the remainder', () => {
    const clip = new Animation(mockAnimator(), {
      loop: true,
      animation_length: 1,
      timeline: { '0.5': 'mid', '1': 'end' }
    })
    const events = collectEvents(clip.getAnimator())
    clip.seek(0.75)
    clip.play()
    clip.tick({ deltaSeconds: 100.5 })
    expect(clip.currentTime).toBeCloseTo(0.25)
    expect(events.timeline).toEqual(Array(64).fill(['mid', 'end']).flat())
  })

  it.each([false, true])('emits exact off-grid endpoint events once (loop %s)', loop => {
    const clip = new Animation(mockAnimator(), {
      loop,
      animation_length: 0.12,
      sound_effects: { '0.12': { effect: 'end' } },
      particle_effects: { '0.12': { effect: 'dust' } },
      timeline: { '0.12': 'mark' }
    })
    const events = collectEvents(clip.getAnimator())
    clip.play()
    clip.tick({ deltaSeconds: 0.12 })
    expect(events.sounds.splice(0)).toEqual(['end'])
    expect(events.particles).toEqual(['dust'])
    expect(events.timeline).toEqual(['mark'])
    clip.tick({ deltaSeconds: 0 })
    expect(events.sounds.splice(0)).toEqual([])
  })

  it('wraps currentTime for looping clips so the timeline can reset', () => {
    const animator = mockAnimator(['torso'])
    const data: ISingleAnimation = {
      loop: true,
      animation_length: 0.5,
      bones: {
        torso: {
          rotation: {
            '0.0': [0, 0, 0],
            '0.5': [90, 0, 0]
          }
        }
      }
    }
    const animation = new Animation(animator, data)
    animation.play()
    animation.tick({ deltaSeconds: 0.6 })

    expect(animation.running).toBe(true)
    expect(animation.currentTime).toBeGreaterThanOrEqual(0)
    expect(animation.currentTime).toBeLessThan(0.5)
  })

  it('applies relative_to entity yaw and preserves signed animation scale', () => {
    const animator = mockAnimator(['root'], Math.PI / 2)
    const data: ISingleAnimation = {
      animation_length: 1,
      bones: {
        root: {
          rotation: { '0': [0, 10, 0] },
          scale: { '0': [-1, 2, -0.5] },
          relative_to: { rotation: 'entity' }
        }
      }
    }
    const animation = new Animation(animator, data)
    animation.seek(0)
    animation.tick({ sampleOnly: true })

    const bone = animator._bones.get('root')!
    expect(bone._rotation[1]).toBeCloseTo((-Math.PI / 180) * 100, 5)
    expect(bone._scale).toEqual([-1, 2, -0.5])
  })

  it('surfaces sound, particle, and timeline events without requiring resource resolution', () => {
    const animation = new Animation(mockAnimator(['root']), {
      animation_length: 1,
      bones: {},
      sound_effects: { '0': { effect: 'step' } },
      particle_effects: { '0': { effect: 'smoke' } },
      timeline: { '0': ['marker.start', 'marker.visible'] }
    })
    const events = collectEvents(animation.getAnimator())

    animation.sampleAt(0, { effects: true })

    expect(events.sounds).toEqual(['step'])
    expect(events.particles).toEqual(['smoke'])
    expect(events.timeline).toEqual(['marker.start', 'marker.visible'])
  })

  it('skips malformed effect entries without crashing the preview', () => {
    const animation = new Animation(mockAnimator(['root']), {
      animation_length: 1,
      bones: {},
      sound_effects: { '0': [null as never, { effect: 'step' }] },
      particle_effects: { '0': [null as never, { effect: 'smoke' }] },
      timeline: { '0': ['marker', { unsupported: true } as never] }
    })
    const events = collectEvents(animation.getAnimator())

    expect(() => animation.sampleAt(0, { effects: true })).not.toThrow()
    expect(events.sounds).toEqual(['step'])
    expect(events.particles).toEqual(['smoke'])
    expect(events.timeline).toEqual(['marker', { unsupported: true }])
  })

  it('emits every event crossed by a large playback step', () => {
    const animation = new Animation(mockAnimator(['root']), {
      animation_length: 2,
      bones: {},
      sound_effects: { '0.25': { effect: 'step' }, '0.5': { effect: 'land' } }
    })
    const events = collectEvents(animation.getAnimator())
    animation.sampleAt(1, { effects: true })
    expect(events.sounds).toEqual(['step', 'land'])
  })

  it('does not skip events authored at the looping endpoint', () => {
    const animation = new Animation(mockAnimator(['root']), {
      loop: true,
      animation_length: 1,
      bones: {},
      sound_effects: { '1': { effect: 'step' } }
    })
    const events = collectEvents(animation.getAnimator())
    animation.play()
    animation.tick({ deltaSeconds: 1.1 })

    expect(events.sounds).toEqual(['step'])
  })

  it('rewinds event cursors when a clip is scrubbed back to its start', () => {
    const animation = new Animation(mockAnimator(['root']), {
      animation_length: 1,
      bones: {},
      sound_effects: { '0': { effect: 'step' } }
    })
    const events = collectEvents(animation.getAnimator())
    animation.seek(0)
    animation.sampleAt(0, { effects: true })
    expect(events.sounds.splice(0)).toEqual(['step'])

    animation.seek(0)
    animation.play()
    animation.tick({ deltaSeconds: 0.1 })
    expect(events.sounds.splice(0)).toEqual(['step'])
  })

  it('honors start_delay before advancing a clip clock', () => {
    const animation = new Animation(mockAnimator(['root']), {
      loop: true,
      animation_length: 1,
      start_delay: '0.5',
      bones: { root: { rotation: { '0': [0, 0, 0], '1': [90, 0, 0] } } }
    })
    animation.play()
    animation.tick({ deltaSeconds: 0.2 })
    expect(animation.currentTime).toBe(0)
    animation.tick({ deltaSeconds: 0.5 })
    expect(animation.currentTime).toBeCloseTo(0.2, 5)
  })

  it('holds the loop endpoint during loop_delay before restarting', () => {
    const animation = new Animation(mockAnimator(['root']), {
      loop: true,
      animation_length: 1,
      loop_delay: '0.5',
      bones: { root: { rotation: { '0': [0, 0, 0], '1': [90, 0, 0] } } }
    })
    animation.play()
    animation.tick({ deltaSeconds: 1.1 })
    expect(animation.currentTime).toBe(1)

    animation.tick({ deltaSeconds: 0.3 })
    expect(animation.currentTime).toBe(1)

    animation.tick({ deltaSeconds: 0.3 })
    expect(animation.currentTime).toBeCloseTo(0.1, 5)
  })
})

describe('Animation channel sampling', () => {
  it('samples authored channel values without moving the playhead', () => {
    const animation = new Animation(mockAnimator(['body']), {
      animation_length: 1,
      bones: {
        body: {
          rotation: { '0.0': [0, 0, 0], '1.0': [90, 0, 0] },
          position: [0, 'q.anim_time * 10', 0]
        }
      }
    })
    const rotation = animation.sampleChannel('body', 'rotation', [0, 0.5, 1])
    expect(rotation[0]?.[0]).toBeCloseTo(0)
    expect(rotation[1]?.[0]).toBeCloseTo(45)
    expect(rotation[2]?.[0]).toBeCloseTo(90)
    // Molang sees the sampled time, and values stay in authored (Bedrock) space.
    expect(animation.sampleChannel('body', 'position', [0.5])[0]?.[1]).toBeCloseTo(5)
    expect(animation.sampleChannel('body', 'scale', [0, 1])).toEqual([null, null])
    expect(animation.currentTime).toBe(0)
  })
})
