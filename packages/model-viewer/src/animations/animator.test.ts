import { collectEvents } from '../../test/collectEvents'
import { describe, expect, it, vi } from 'vite-plus/test'
import { ParticleRuntime } from '@salplabs/particle-renderer'

import { Animator } from './animator'
import { mockBone } from '../../test/mockBone'
function createAnimator(bones: string[] = ['body', 'head']) {
  const map = new Map(bones.map(name => [name, mockBone()]))
  const model = {
    getBoneMap: () => map,
    getGroup: () => ({ rotation: { y: 0 } })
  }
  const animator = new Animator(model as never)
  animator.setupDefaultBonePoses()
  return { animator, bones: map }
}

describe('Animator multi-play stack', () => {
  it('uses one explicit delta for every playing clip', () => {
    const { animator } = createAnimator()
    animator.addAnimation('a', { loop: true, animation_length: 2, bones: {} })
    animator.addAnimation('b', { loop: true, animation_length: 2, bones: {} })
    animator.play('a')
    animator.play('b')
    const clock = vi.spyOn(Date, 'now')
    animator.tick(0.125)
    expect(animator.getAnimation('a')!.currentTime).toBeCloseTo(0.125)
    expect(animator.getAnimation('b')!.currentTime).toBeCloseTo(0.125)
    expect(clock).not.toHaveBeenCalled()
    clock.mockRestore()
  })

  it('updates, removes, and renames clips without clearing the playback stack', () => {
    const { animator } = createAnimator()
    animator.addAnimation('walk', { loop: true, animation_length: 2, bones: {} })
    animator.addAnimation('look', { loop: true, animation_length: 2, bones: {} })
    animator.play('walk')
    animator.play('look')
    animator.tick(0.5)

    animator.upsertAnimation('walk', { loop: true, animation_length: 4, bones: {} })
    expect(animator.getAnimation('walk')!.currentTime).toBeCloseTo(0.5)
    expect(animator.isClipPlaying('walk')).toBe(true)
    expect(animator.renameAnimation('walk', 'run')).toBe(true)
    expect(animator.isClipPlaying('run')).toBe(true)
    expect(animator.removeAnimation('look')).toBe(true)
    expect(animator.getPlayingAnimationIds()).toEqual(['run'])
  })

  it('reports sound, particle and timeline events once as the clip advances', () => {
    const { animator } = createAnimator()
    const events = collectEvents(animator)
    animator.addAnimation('events', {
      animation_length: 1,
      bones: {},
      sound_effects: { '0': { effect: 'step' } },
      particle_effects: { '0': { effect: 'dust' } },
      timeline: { '0': 'marker' }
    })
    animator.play('events')
    animator.tick(0.05)
    animator.tick(0.05)
    expect(events).toEqual({ sounds: ['step'], particles: ['dust'], timeline: ['marker'] })
  })

  it('owns clip audio through play, pause, seek, stop, reload, and disposal', () => {
    const { animator } = createAnimator()
    for (const id of ['walk', 'look'])
      animator.addAnimation(id, {
        animation_length: 2,
        bones: {},
        sound_effects: { '0': { effect: 'step' } }
      })
    const player = { play: vi.fn(), stop: vi.fn(), dispose: vi.fn() }
    animator.setEffectLayer('editor', { player })
    animator.play('walk')
    animator.play('look')
    animator.tick(0.05)
    const walk = animator.getAnimation('walk')!
    const look = animator.getAnimation('look')!
    expect(player.play).toHaveBeenCalledWith('step', walk)
    expect(player.play).toHaveBeenCalledWith('step', look)
    animator.pause('walk')
    expect(player.stop).toHaveBeenLastCalledWith(walk)
    animator.seek('look', 0.5)
    expect(player.stop).toHaveBeenLastCalledWith(look)
    animator.stop('walk')
    expect(player.stop).toHaveBeenLastCalledWith(walk)
    animator.pauseAll()
    expect(player.stop).toHaveBeenLastCalledWith()
    animator.stopAll()
    expect(player.stop).toHaveBeenLastCalledWith()
    // A reload ends the clips' voices and keeps the player for the next clips.
    animator.clearAnimations()
    expect(player.stop).toHaveBeenLastCalledWith()
    expect(player.dispose).not.toHaveBeenCalled()
    animator.dispose()
    expect(player.dispose).toHaveBeenCalledOnce()
  })

  it('disposes replaced audio players while stale cleanup leaves the current player attached', () => {
    const { animator } = createAnimator()
    const previous = { play: vi.fn(), stop: vi.fn(), dispose: vi.fn() }
    const current = { play: vi.fn(), stop: vi.fn(), dispose: vi.fn() }
    animator.setEffectLayer('editor', { player: previous })
    animator.setEffectLayer('editor', { player: current })
    expect(previous.dispose).toHaveBeenCalledOnce()
    expect(animator.clearPlayer('editor', previous)).toBe(false)
    expect(current.dispose).not.toHaveBeenCalled()
    animator.dispose()
    expect(current.dispose).toHaveBeenCalledOnce()
  })

  it('detaches replaced particle runtimes and ignores stale cleanup', () => {
    const { animator } = createAnimator()
    const oldRuntime = new ParticleRuntime()
    const newRuntime = new ParticleRuntime()
    const disposeOld = vi.spyOn(oldRuntime, 'dispose')

    animator.setEffectLayer('editor', { runtime: oldRuntime })
    animator.setEffectLayer('editor', { runtime: newRuntime })

    expect(disposeOld).toHaveBeenCalledOnce()
    expect(animator.effects.editor.runtime).toBe(newRuntime)
    expect(animator.clearRuntime('editor', oldRuntime)).toBe(false)
    expect(animator.effects.editor.runtime).toBe(newRuntime)
  })

  it('hands its effect layers to the next animator without disposing them', () => {
    const { animator } = createAnimator()
    const next = createAnimator().animator
    const runtime = new ParticleRuntime()
    const dispose = vi.spyOn(runtime, 'dispose')
    const player = { play: vi.fn(), stop: vi.fn(), dispose: vi.fn() }
    const effects = new Map([['smoke', { source: {} }]])
    animator.setParticleEffects(effects)
    animator.setEffectLayer('editor', { runtime })
    animator.setEffectLayer('entity', { player })
    next.restoreEffects(animator.takeEffects())
    animator.dispose()
    expect(dispose).not.toHaveBeenCalled()
    expect(player.dispose).not.toHaveBeenCalled()
    expect(next.effects.editor.runtime).toBe(runtime)
    expect(next.getParticleEffect('smoke')).toBe(effects.get('smoke'))
    next.emitSound('roar', { entityLayer: true })
    expect(player.play).toHaveBeenCalledOnce()
    next.dispose()
    expect(dispose).toHaveBeenCalledOnce()
    expect(player.dispose).toHaveBeenCalledOnce()
  })

  it('clears the active particle runtime idempotently', () => {
    const { animator } = createAnimator()
    const runtime = new ParticleRuntime()
    const dispose = vi.spyOn(runtime, 'dispose')

    animator.setEffectLayer('editor', { runtime })

    expect(animator.clearRuntime('editor', runtime)).toBe(true)
    expect(dispose).toHaveBeenCalledOnce()
    expect(animator.effects.editor.runtime).toBeUndefined()
    expect(animator.clearRuntime('editor', runtime)).toBe(false)
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('detaches a particle runtime when disposal fails and keeps the host documents', () => {
    const { animator } = createAnimator()
    const runtime = new ParticleRuntime()
    const failure = new Error('Particle unsubscribe failed')
    const release = runtime.dispose.bind(runtime)
    const dispose = vi.spyOn(runtime, 'dispose').mockImplementation(() => {
      release()
      throw failure
    })
    animator.setEffectLayer('editor', { runtime })
    animator.setParticleEffects(new Map([['smoke', { source: {} }]]))
    expect(() => animator.clearRuntime('editor', runtime)).toThrow(failure)
    expect(animator.effects.editor.runtime).toBeUndefined()
    expect(animator.getParticleEffect('smoke')).toEqual({ source: {} })
    expect(animator.clearRuntime('editor', runtime)).toBe(false)
    expect(dispose).toHaveBeenCalledOnce()
    const replacement = new ParticleRuntime()
    animator.setEffectLayer('editor', { runtime: replacement })
    expect(animator.clearRuntime('editor', runtime)).toBe(false)
    expect(animator.effects.editor.runtime).toBe(replacement)
    animator.dispose()
  })

  it('detaches a throwing sound player once and allows a replacement', () => {
    const { animator } = createAnimator()
    const failure = new Error('Sound unsubscribe failed')
    const previous = {
      play: vi.fn(),
      stop: vi.fn(),
      dispose: vi.fn(() => {
        throw failure
      })
    }
    const replacement = { play: vi.fn(), stop: vi.fn(), dispose: vi.fn() }
    animator.setEffectLayer('editor', { player: previous })
    expect(() => animator.clearPlayer('editor', previous)).toThrow(failure)
    expect(animator.clearPlayer('editor', previous)).toBe(false)
    expect(previous.dispose).toHaveBeenCalledOnce()
    animator.setEffectLayer('editor', { player: replacement })
    expect(animator.clearPlayer('editor', previous)).toBe(false)
    animator.emitSound('step', { entityLayer: false })
    expect(replacement.play).toHaveBeenCalledOnce()
    animator.dispose()
    expect(replacement.dispose).toHaveBeenCalledOnce()
  })

  function loopingAnimator() {
    const { animator } = createAnimator()
    for (const id of ['a', 'b'])
      animator.addAnimation(id, { loop: true, animation_length: 1, bones: {} })
    return animator
  }
  it('play without exclusive keeps other clips running', () => {
    const animator = loopingAnimator()

    animator.play('a')
    animator.play('b')

    expect(animator.getPlayingAnimationIds()).toEqual(['a', 'b'])
    expect(animator.getAnimation('a')!.running).toBe(true)
    expect(animator.getAnimation('b')!.running).toBe(true)
    expect(animator.getActiveAnimationId()).toBe('b')
  })

  it('exclusive play clears other playing clips', () => {
    const animator = loopingAnimator()

    animator.play('a')
    animator.play('b', { exclusive: true })

    expect(animator.getPlayingAnimationIds()).toEqual(['b'])
    expect(animator.getAnimation('a')!.running).toBe(false)
  })

  it('pausing one clip leaves others running', () => {
    const { animator } = createAnimator()
    animator.addAnimation('a', {
      loop: true,
      animation_length: 2,
      bones: {}
    })
    animator.addAnimation('b', {
      loop: true,
      animation_length: 2,
      bones: {}
    })
    animator.play('a')
    animator.play('b')
    animator.tick(0.2)
    const timeA = animator.getAnimation('a')!.currentTime
    expect(timeA).toBeGreaterThan(0.1)

    animator.pause('b')
    animator.tick(0.2)

    expect(animator.getAnimation('b')!.running).toBe(false)
    expect(animator.getAnimation('a')!.running).toBe(true)
    expect(animator.getAnimation('a')!.currentTime).toBeGreaterThan(timeA)
  })

  it('pause keeps a clip stacked and seek samples clips that are not playing', () => {
    const { animator, bones } = createAnimator(['body'])
    animator.addAnimation('pose', {
      loop: true,
      animation_length: 1,
      bones: {
        body: {
          position: {
            '0.0': [0, 0, 0],
            '1.0': [0, 4, 0]
          }
        }
      }
    })

    // Scrubbing is a pose preview even before the clip is added to playback.
    animator.seek('pose', 0.5)
    expect(animator.getPlayingAnimationIds()).toEqual([])
    expect(bones.get('body')!._position[1]).toBeCloseTo(2, 5)

    animator.play('pose')
    animator.pause('pose')
    expect(animator.getPlayingAnimationIds()).toEqual(['pose'])
    expect(animator.getAnimation('pose')!.running).toBe(false)
    expect(animator.getAnimation('pose')!.currentTime).toBeCloseTo(0.5, 5)
    expect(bones.get('body')!._position[1]).toBeCloseTo(2, 5)

    // Stop must remove a frozen clip and restore the bind pose, not merely
    // pause its clock again.
    expect(animator.stop('pose')).toBe(true)
    expect(animator.getPlayingAnimationIds()).toEqual([])
    expect(animator.getAnimation('pose')!.currentTime).toBe(0)
    expect(bones.get('body')!._position[1]).toBeCloseTo(0, 5)
  })

  it('drives animation particles only while the owning clip advances', () => {
    const { animator } = createAnimator()
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    animator.setEffectLayer('editor', { runtime })
    animator.setParticleEffects(
      new Map([
        [
          'smoke',
          {
            path: 'smoke.json',
            source: {
              particle_effect: {
                components: {
                  'minecraft:emitter_rate_steady': { spawn_rate: 0 },
                  'minecraft:emitter_lifetime_once': { active_time: 10 }
                }
              }
            }
          }
        ]
      ])
    )
    animator.addAnimation('clip', {
      loop: true,
      animation_length: 2,
      bones: {},
      particle_effects: { '0': { effect: 'smoke', bind_to_actor: false } }
    })
    animator.play('clip')

    animator.tick(0.25)
    const instance = [...runtime.effects][0]
    expect(instance!.timeSeconds).toBeCloseTo(0.25, 5)

    animator.pause('clip')
    const pausedAt = instance!.timeSeconds
    runtime.advance(1)
    animator.tick(0.5)
    expect(instance!.timeSeconds).toBeCloseTo(pausedAt, 5)

    animator.play('clip')
    animator.tick(0.25)
    expect(instance!.timeSeconds).toBeGreaterThan(pausedAt)
    runtime.dispose()
  })

  it('stopping one clip removes only that clip from the stack', () => {
    const { animator } = createAnimator()
    animator.addAnimation('a', { loop: true, animation_length: 1, bones: {} })
    animator.addAnimation('b', { loop: true, animation_length: 1, bones: {} })
    animator.play('a')
    animator.play('b')
    animator.seek('a', 0.25)
    animator.seek('b', 0.5)

    expect(animator.stop('a')).toBe(true)
    expect(animator.getPlayingAnimationIds()).toEqual(['b'])
    expect(animator.getAnimation('a')!.running).toBe(false)
    expect(animator.getAnimation('a')!.currentTime).toBeCloseTo(0.25, 5)
    expect(animator.getAnimation('b')!.running).toBe(true)
    animator.stop()
    expect(animator.getPlayingAnimationIds()).toEqual([])
    expect(animator.getAnimation('b')!.currentTime).toBe(0)
  })

  it('setClipPlaying false resets the final clip to the start', () => {
    const { animator } = createAnimator()
    animator.addAnimation('clip', { loop: true, animation_length: 1, bones: {} })

    animator.setClipPlaying('clip', true)
    animator.seek('clip', 0.4)
    expect(animator.setClipPlaying('clip', false)).toBe(true)

    expect(animator.getPlayingAnimationIds()).toEqual([])
    expect(animator.getAnimation('clip')!.currentTime).toBe(0)
  })

  it('stacks two playing clips additively onto bones', () => {
    const { animator, bones } = createAnimator(['body'])
    animator.addAnimation('a', {
      loop: true,
      animation_length: 1,
      bones: {
        body: {
          rotation: {
            '0.0': [10, 0, 0],
            '1.0': [10, 0, 0]
          }
        }
      }
    })
    animator.addAnimation('b', {
      loop: true,
      animation_length: 1,
      bones: {
        body: {
          rotation: {
            '0.0': [20, 0, 0],
            '1.0': [20, 0, 0]
          }
        }
      }
    })
    animator.setClipPlaying('a', true)
    animator.setClipPlaying('b', true)
    animator.getAnimation('a')!.pause()
    animator.getAnimation('b')!.pause()
    animator.seek('a', 0)

    const bone = bones.get('body')!
    expect(bone._rotation[0]).toBeCloseTo((-30 * Math.PI) / 180, 5)
  })

  it('stacks scale deltas around the rest scale', () => {
    const { animator, bones } = createAnimator(['body'])
    animator.addAnimation('a', {
      loop: true,
      animation_length: 1,
      bones: { body: { scale: { '0.0': [2, 1, 1] } } }
    })
    animator.addAnimation('b', {
      loop: true,
      animation_length: 1,
      bones: { body: { scale: { '0.0': [3, 1, 1] } } }
    })
    animator.setClipPlaying('a', true)
    animator.setClipPlaying('b', true)
    animator.getAnimation('a')!.pause()
    animator.getAnimation('b')!.pause()
    animator.seek('a', 0)

    expect(bones.get('body')!._scale[0]).toBeCloseTo(4, 5)
  })

  it('once clip drops from the stack and can be played again', () => {
    const { animator } = createAnimator()
    animator.addAnimation('once', {
      loop: false,
      animation_length: 0.2,
      bones: {}
    })
    animator.addAnimation('loop', {
      loop: true,
      animation_length: 1,
      bones: {}
    })
    animator.play('once')
    animator.play('loop')

    animator.tick(0.25)

    expect(animator.getAnimation('once')!.running).toBe(false)
    expect(animator.getAnimation('once')!.currentTime).toBe(0)
    expect(animator.isClipPlaying('once')).toBe(false)
    expect(animator.getAnimation('loop')!.running).toBe(true)

    animator.play('once')
    expect(animator.getAnimation('once')!.running).toBe(true)
    expect(animator.isClipPlaying('once')).toBe(true)
  })

  it.each([
    'query.modified_distance_moved',
    'q.anim_time + q.delta_time',
    'math.max(q.anim_time, q.modified_distance_moved)'
  ])('only fires newly crossed cycles with %s', clock => {
    const { animator } = createAnimator()
    const events = collectEvents(animator)
    animator.addAnimation('loop', {
      loop: true,
      animation_length: 0.125,
      anim_time_update: clock,
      sound_effects: { '0.125': { effect: 'end' } }
    })
    animator.play('loop')
    for (let i = 0; i < 5; i++) {
      animator.tick(0.125)
      expect(events.sounds.splice(0)).toEqual(['end'])
    }
    animator.tick(0.3125)
    expect(events.sounds.splice(0)).toEqual(['end', 'end'])
    animator.tick(0.0625)
    expect(events.sounds.splice(0)).toEqual(['end'])
    animator.seek('loop', 0)
    animator.tick(0.125)
    expect(events.sounds.splice(0)).toEqual(['end'])
  })

  it.each(['query.modified_distance_moved', 'math.max(q.anim_time, q.modified_distance_moved)'])(
    'does not replay %s on the frame after suspension',
    clock => {
      const { animator } = createAnimator()
      const events = collectEvents(animator)
      animator.addAnimation('loop', {
        loop: true,
        animation_length: 0.125,
        anim_time_update: clock,
        sound_effects: { '0.125': { effect: 'end' } }
      })
      animator.play('loop')
      animator.tick(8)
      animator.tick(0.01)
      expect(events.sounds.splice(0)).toEqual([])
    }
  )

  it('skips a suspended event even when its decimal timestamp matches the remainder', () => {
    const { animator } = createAnimator()
    const events = collectEvents(animator)
    animator.addAnimation('loop', {
      loop: true,
      animation_length: 1,
      sound_effects: { '0.1': { effect: 'start' } }
    })
    animator.play('loop')
    animator.tick(4.1)
    animator.tick(0.01)
    expect(events.sounds.splice(0)).toEqual([])
  })

  it('collects a large batch of events without exceeding the argument limit', () => {
    const { animator } = createAnimator()
    const events = collectEvents(animator)
    animator.addAnimation('loop', {
      loop: true,
      animation_length: 0.04,
      timeline: { '0.02': Array(2100).fill('mark') }
    })
    animator.play('loop')
    animator.tick(2.56)
    expect(events.timeline).toHaveLength(2100 * 64)
  })

  it('moves the pose without replaying missed events after a long frame gap', () => {
    const { animator, bones } = createAnimator()
    const events = collectEvents(animator)
    animator.addAnimation('loop', {
      loop: true,
      animation_length: 1,
      bones: { body: { position: [0, 'q.anim_time', 0] } },
      sound_effects: { '0.1': { effect: 'start' }, '0.5': { effect: 'next' } }
    })
    animator.play('loop')
    animator.tick(30.25)
    expect(events.sounds.splice(0)).toEqual([])
    expect(bones.get('body')!._position[1]).toBeCloseTo(0.25)
    animator.tick(0.25)
    expect(events.sounds.splice(0)).toEqual(['next'])
  })

  it('resets a finished once pose to the geometry default', () => {
    const { animator, bones } = createAnimator(['body'])
    const bone = bones.get('body')!
    bone.userData.defaultPosition = [1, 2, 3]
    bone.position.set(1, 2, 3)
    animator.addAnimation('move_once', {
      loop: false,
      animation_length: 0.2,
      bones: {
        body: {
          position: {
            '0': [0, 0, 0],
            '0.2': [0, 4, 0]
          }
        }
      }
    })
    animator.play('move_once')
    expect(bone._position).toEqual([1, 2, 3])

    animator.tick(0.25)
    expect(bone._position).toEqual([1, 6, 3])
    expect(animator.isClipPlaying('move_once')).toBe(false)
    expect(animator.shouldTick).toBe(true)

    animator.tick(0.05)
    expect(animator.shouldTick).toBe(false)
    expect(bone._position).toEqual([1, 2, 3])
  })

  it('hold clip freezes in the stack and restarts on play', () => {
    const { animator, bones } = createAnimator(['body'])
    animator.addAnimation('hold', {
      loop: 'hold_on_last_frame',
      animation_length: 0.2,
      bones: {
        body: {
          position: {
            '0.0': [0, 0, 0],
            '0.2': [0, 4, 0]
          }
        }
      }
    })
    animator.play('hold')
    animator.tick(0.25)

    expect(animator.getAnimation('hold')!.running).toBe(false)
    expect(animator.getAnimation('hold')!.currentTime).toBe(0.2)
    expect(animator.isClipPlaying('hold')).toBe(true)
    expect(bones.get('body')!._position[1]).toBeCloseTo(4, 5)

    animator.play('hold')
    expect(animator.getAnimation('hold')!.running).toBe(true)
    expect(animator.getAnimation('hold')!.currentTime).toBe(0)
  })
})

describe('Animator rest layer', () => {
  const setup = { loop: true, bones: { body: { position: [0, 2, 0] } } }
  const walk: import('../schema/animation').ISingleAnimation = {
    loop: true,
    animation_length: 1,
    bones: { body: { position: [0, 3, 0] } }
  }
  /** An entity whose scripts start every clip it is given. */
  const entity = (clips: Record<string, unknown>, scripts: Record<string, unknown> = {}) => ({
    definition: {
      description: { scripts: { animate: Object.keys(clips), ...scripts } },
      controllers: {}
    },
    clips: clips as never
  })

  it('skips entity time before a clip became active', () => {
    const { animator } = createAnimator()
    const events = collectEvents(animator)
    const move = {
      loop: true,
      animation_length: 0.125,
      anim_time_update: 'q.life_time',
      sound_effects: { '0.125': { effect: 'end' } }
    }
    animator.setEntity(entity({ move }, { animate: [{ move: 'q.life_time >= 8' }] }))
    for (let frame = 0; frame < 64; frame++) animator.tick(0.125)
    const clip = animator.getRestAnimation('move')!
    expect(events.sounds.splice(0)).toEqual(['end'])
    animator.tick(0.01)
    expect(events.sounds.splice(0)).toEqual([])
    expect(clip.currentTime).toBeCloseTo(0.01)
  })

  it('composes under editor clips without ever being one of them', () => {
    const { animator, bones } = createAnimator()
    animator.setEntity(entity({ 'animation.pig.setup': setup }))
    expect(bones.get('body')!._position[1]).toBeCloseTo(2)
    animator.addAnimation('walk', walk)
    expect(animator.listAnimationIds()).toEqual(['walk'])
    expect(animator.getPlayingAnimationIds()).toEqual([])
    expect(animator.getActiveAnimationId()).toBe('walk')
    expect(animator.select('animation.pig.setup')).toBe(false)
    expect(animator.getRestLayerIds()).toEqual(['animation.pig.setup'])

    animator.play('walk', { exclusive: true })
    animator.tick(0.1)
    expect(bones.get('body')!._position[1]).toBeCloseTo(5)
    // Pose capture measures from the rest pose, so keys hold only the clip.
    const rest = bones.get('body')!.userData as { restPose?: { position: number[] } }
    expect(rest.restPose?.position[1]).toBeCloseTo(2)

    animator.stop()
    animator.resetToBindPose()
    expect(bones.get('body')!._position[1]).toBeCloseTo(2)
  })

  it('plays a once clip again from the start each time its condition returns', () => {
    const { animator } = createAnimator()
    const attack = { animation_length: 0.5, bones: { body: { position: [0, 1, 0] } } }
    animator.setEntity(entity({ attack }, { animate: [{ attack: 'query.is_attacking' }] }), {
      is_attacking: 1
    })
    animator.tick(0.6)
    expect(animator.getRestAnimation('attack')!.finished).toBe(true)
    // The condition drops, then holds again: the clip starts over.
    animator.setEntityScenario({ is_attacking: 0 })
    animator.tick(0.05)
    animator.setEntityScenario({ is_attacking: 1 })
    animator.tick(0.1)
    const clip = animator.getRestAnimation('attack')!
    expect(clip.finished).toBe(false)
    expect(clip.currentTime).toBeCloseTo(0.1)
  })

  it('returns to the bind pose when cleared, and leaves editor clips alone', () => {
    const { animator, bones } = createAnimator()
    animator.setEntity(entity({ setup }))
    animator.setEntity(null)
    expect(bones.get('body')!._position[1]).toBe(0)
    expect((bones.get('body')!.userData as { restPose?: unknown }).restPose).toBeUndefined()
    animator.addAnimation('walk', walk)
    animator.play('walk')
    animator.setEntity(entity({ setup }))
    animator.setEntity(null)
    // The editor's stack survives the rest layer changing under it.
    expect(animator.getPlayingAnimationIds()).toEqual(['walk'])
    expect(bones.get('body')!._position[1]).toBeCloseTo(3)
  })

  it.each(['q.life_time < 0.1 || q.life_time >= 0.2', 'v.enabled'])(
    'keeps time while a timed controller condition is false (%s)',
    condition => {
      const { animator } = createAnimator()
      animator.setEntity({
        definition: {
          description: {
            scripts: {
              pre_animation: ['v.enabled = q.life_time < 0.1 || q.life_time >= 0.2;'],
              animate: [{ root: condition }]
            }
          },
          controllers: {
            root: {
              states: { default: { transitions: [{ ready: 'q.life_time >= 0.3' }] }, ready: {} }
            }
          }
        },
        clips: {}
      })
      for (let frame = 0; frame < 10 && animator.shouldTick; frame++) animator.tick(0.05)
      expect(animator.getEntityRuntime()!.states.root).toBe('ready')
      expect(animator.shouldTick).toBe(true)
      animator.dispose()
    }
  )

  it('waits for the first timed activation of a child without firing early', () => {
    const { animator } = createAnimator()
    animator.setEntity({
      definition: {
        description: { scripts: { animate: ['root'] } },
        controllers: {
          root: { states: { default: { animations: [{ child: 'q.life_time >= 0.2' }] } } },
          child: {
            states: { default: { transitions: [{ ready: 'q.life_time >= 0.3' }] }, ready: {} }
          }
        }
      },
      clips: {}
    })
    expect(animator.getEntityRuntime()!.states.child).toBeUndefined()
    for (let frame = 0; frame < 10 && animator.shouldTick; frame++) animator.tick(0.05)
    expect(animator.getEntityRuntime()!.states.child).toBe('ready')
    expect(animator.shouldTick).toBe(true)
    animator.dispose()
  })

  it('reactivates a controller driven by a scenario track', () => {
    const { animator } = createAnimator()
    let now = 0
    animator.setEntity(
      {
        definition: {
          description: { scripts: { animate: [{ root: 'q.enabled' }] } },
          controllers: {
            root: {
              states: { default: { transitions: [{ ready: 'q.life_time >= 0.3' }] }, ready: {} }
            }
          }
        },
        clips: {}
      },
      { enabled: () => Number(now < 0.1 || now >= 0.2) }
    )
    for (let frame = 0; frame < 10 && animator.shouldTick; frame++) {
      now += 0.05
      animator.tick(0.05)
    }
    expect(animator.getEntityRuntime()!.states.root).toBe('ready')
    expect(animator.shouldTick).toBe(true)
    animator.dispose()
  })

  it.each(['on_entry', 'on_exit'])(
    'reevaluates earlier controllers after a later %s script',
    script => {
      const { animator } = createAnimator()
      const enable = ['v.enabled = 1;']
      animator.setEntity({
        definition: {
          description: {
            scripts: { initialize: enable, animate: [{ watcher: 'v.enabled' }, 'driver'] }
          },
          controllers: {
            watcher: {
              states: { default: { transitions: [{ ready: 'q.life_time >= 0.2' }] }, ready: {} }
            },
            driver: {
              states: {
                default: { transitions: [{ paused: 'q.life_time >= 0.05' }] },
                paused: {
                  on_entry: ['v.enabled = 0;'],
                  on_exit: script === 'on_exit' ? enable : [],
                  transitions: [{ done: 'q.life_time >= 0.1' }]
                },
                done: { on_entry: script === 'on_entry' ? enable : [] }
              }
            }
          }
        },
        clips: {}
      })
      for (let frame = 0; frame < 10 && animator.shouldTick; frame++) animator.tick(0.05)
      expect(animator.getEntityRuntime()!.states.watcher).toBe('ready')
      expect(animator.shouldTick).toBe(false)
      animator.dispose()
    }
  )

  it('schedules a delayed clip in a terminal controller state', () => {
    const { animator, bones } = createAnimator()
    animator.setEntity({
      definition: {
        description: { scripts: { animate: ['root'] } },
        controllers: {
          root: {
            states: {
              default: { transitions: [{ ready: 'q.life_time >= 0.1' }] },
              ready: { animations: [{ move: 'q.life_time > 0.1' }] }
            }
          }
        }
      },
      clips: { move: { loop: true, bones: { body: { position: [0, 5, 0] } } } }
    })
    for (let frame = 0; frame < 10 && animator.shouldTick; frame++) animator.tick(0.05)
    expect(bones.get('body')!._position[1]).toBe(5)
    animator.dispose()
  })

  it('keeps reevaluating an active time condition when the state has no exits', () => {
    const { animator, bones } = createAnimator()
    animator.setEntity(entity({ setup }, { animate: [{ setup: 'q.life_time < 0.2' }] }))
    expect(bones.get('body')!._position[1]).toBe(2)
    for (let frame = 0; frame < 10 && animator.shouldTick; frame++) animator.tick(0.05)
    expect(bones.get('body')!._position[1]).toBe(0)
    animator.dispose()
  })

  it('rests a disabled child with only an initialized variable', () => {
    const { animator } = createAnimator()
    animator.setEntity({
      definition: {
        description: { scripts: { initialize: ['v.enabled = 0;'], animate: ['root'] } },
        controllers: {
          root: { states: { default: { animations: [{ child: 'v.enabled' }] } } },
          child: { states: { default: {} } }
        }
      },
      clips: {}
    })
    expect(animator.shouldTick).toBe(false)
    animator.dispose()
  })

  it('does not start an idle clock for a disabled variable-controlled controller', () => {
    const { animator } = createAnimator()
    animator.setEntity({
      definition: {
        description: {
          scripts: { initialize: ['v.enabled = 0;'], animate: [{ root: 'v.enabled' }] }
        },
        controllers: { root: { states: { default: {} } } }
      },
      clips: {}
    })
    expect(animator.shouldTick).toBe(false)
    animator.dispose()
  })

  it('asks for frames only while a rest clip changes over time', () => {
    const { animator } = createAnimator()
    animator.setEntity(entity({ setup }))
    expect(animator.shouldTick).toBe(false)
    animator.setEntity(
      entity({
        rods: { loop: true, bones: { body: { rotation: [0, 'query.life_time * 90', 0] } } }
      })
    )
    expect(animator.shouldTick).toBe(true)
  })

  it('schedules a rest pose animated through pre_animation', () => {
    const { animator, bones } = createAnimator()
    animator.setEntity(
      entity(
        { pose: { loop: true, bones: { body: { position: [0, 'v.lift', 0] } } } },
        { pre_animation: ['v.lift = q.life_time;'] }
      )
    )
    expect(animator.shouldTick).toBe(true)
    animator.tick(0.25)
    expect(bones.get('body')!._position[1]).toBeCloseTo(0.25)
  })

  it('schedules a rest pose with a changing blend weight', () => {
    const { animator, bones } = createAnimator()
    animator.setEntity(entity({ pose: { ...setup, blend_weight: 'q.life_time' } }))
    expect(animator.shouldTick).toBe(true)
    animator.tick(0.25)
    expect(bones.get('body')!._position[1]).toBeCloseTo(0.5)
  })

  it('does not schedule frames for a crossfade once its controller is inactive', () => {
    const { animator } = createAnimator()
    animator.setEntity(
      {
        definition: {
          description: { scripts: { animate: [{ move: 'q.enabled' }] } },
          controllers: {
            move: {
              states: {
                default: {
                  animations: ['idle'],
                  transitions: [{ end: 'q.go' }],
                  blend_transition: 1
                },
                end: { animations: ['up'] }
              }
            }
          }
        },
        clips: { idle: { bones: {} }, up: { bones: {} } }
      },
      { enabled: 1 }
    )
    animator.setEntityScenario({ enabled: 1, go: 1 })
    animator.tick(0)
    expect(animator.shouldTick).toBe(true)
    animator.setEntityScenario({ enabled: 0 })
    animator.tick(0.1)
    expect(animator.shouldTick).toBe(false)
  })

  it('keeps ticking a crossfade until the terminal pose takes over', () => {
    const { animator, bones } = createAnimator()
    animator.setEntity({
      definition: {
        description: { scripts: { animate: ['move'] } },
        controllers: {
          move: {
            states: {
              default: {
                animations: ['idle'],
                transitions: [{ end: 'query.go' }],
                blend_transition: 0.5
              },
              end: { animations: ['up'] }
            }
          }
        }
      },
      clips: {
        idle: { bones: { body: { position: [0, 2, 0] } } },
        up: { bones: { body: { position: [0, 6, 0] } } }
      }
    })
    animator.setEntityScenario({ go: 1 })
    animator.tick(0)
    expect(bones.get('body')!._position[1]).toBeCloseTo(2)
    expect(animator.shouldTick).toBe(true)
    animator.tick(0.25)
    expect(bones.get('body')!._position[1]).toBeCloseTo(4)
    expect(animator.shouldTick).toBe(true)
    animator.tick(0.25)
    expect(bones.get('body')!._position[1]).toBeCloseTo(6)
    expect(animator.shouldTick).toBe(false)
  })

  it('stops asking for frames once a finite rest clip has played', () => {
    const { animator } = createAnimator()
    animator.setEntity(
      entity({
        rise: { animation_length: 0.5, bones: { body: { position: [0, 'q.anim_time * 4', 0] } } }
      })
    )
    expect(animator.shouldTick).toBe(true)
    animator.tick(0.25)
    expect(animator.shouldTick).toBe(true)
    animator.tick(0.5)
    expect(animator.shouldTick).toBe(false)
  })

  it('runs the scripts and holds the entity still under the default scenario', () => {
    const { animator, bones } = createAnimator()
    animator.setEntity(
      entity(
        {
          pose: {
            loop: true,
            bones: { body: { position: [0, 'variable.lift + query.modified_move_speed', 0] } }
          }
        },
        { initialize: ['variable.lift = 4;'] }
      )
    )
    expect(bones.get('body')!._position[1]).toBeCloseTo(4)
  })

  it('plays a controller state chosen by the scenario, crossfading between states', () => {
    const { animator, bones } = createAnimator()
    animator.setEntity({
      definition: {
        description: {
          animations: {
            idle: 'animation.idle',
            walk: 'animation.walk',
            move: 'controller.animation.move'
          },
          scripts: { animate: ['move'] }
        },
        controllers: {
          'controller.animation.move': {
            initial_state: 'default',
            states: {
              default: {
                animations: ['idle'],
                transitions: [{ walking: 'query.modified_move_speed > 0.1' }],
                blend_transition: 0.5
              },
              walking: {
                animations: ['walk'],
                transitions: [{ default: 'query.modified_move_speed <= 0.1' }]
              }
            }
          }
        }
      },
      clips: {
        'animation.idle': { loop: true, bones: { body: { position: [0, 2, 0] } } },
        'animation.walk': { loop: true, bones: { body: { position: [0, 6, 0] } } }
      }
    })
    expect(bones.get('body')!._position[1]).toBeCloseTo(2)
    animator.setEntityScenario({ modified_move_speed: 1 })
    // The transition fires this frame; its 0.5 s crossfade starts from idle.
    animator.tick(0.1)
    expect(animator.getEntityRuntime()!.states).toEqual({ 'controller.animation.move': 'walking' })
    expect(bones.get('body')!._position[1]).toBeCloseTo(2)
    // Halfway through: idle and walk at half weight each.
    animator.tick(0.25)
    expect(bones.get('body')!._position[1]).toBeCloseTo(4)
    animator.tick(0.5)
    expect(bones.get('body')!._position[1]).toBeCloseTo(6)
  })

  it('runs the entity to where its scenario leads, whatever it showed before', () => {
    const controller = (from: string, to: string, condition: string) => ({
      animations: [from],
      transitions: [{ [to]: condition }],
      blend_transition: 0.4
    })
    const entity: Parameters<Animator['setEntity']>[0] = {
      definition: {
        description: {
          animations: {
            rest: 'animation.rest',
            reach: 'animation.reach',
            move: 'controller.animation.move'
          },
          scripts: { animate: ['move'] }
        },
        controllers: {
          'controller.animation.move': {
            initial_state: 'rest',
            states: {
              rest: controller('rest', 'reach', 'query.has_target'),
              reach: controller('reach', 'rest', '!query.has_target')
            }
          }
        }
      },
      clips: {
        'animation.rest': { loop: true, bones: { body: { position: [0, 2, 0] } } },
        'animation.reach': { loop: true, bones: { body: { position: [0, 6, 0] } } }
      }
    }
    const { animator, bones } = createAnimator()
    // A clip the editor holds but does not play stays out of the pose.
    animator.addAnimation('animation.editor', {
      loop: true,
      bones: { body: { position: [0, 10, 0] } }
    })
    animator.setEntity(entity)
    // The variants grid's order: each cell shows its own state, not the last one's.
    for (const target of [0, 1, 0, 1]) {
      animator.setEntityScenario({ has_target: target })
      animator.runEntity(1)
      expect(bones.get('body')!._position[1]).toBeCloseTo(target ? 6 : 2)
    }
  })

  describe('effects while the entity runs', () => {
    const smoke = {
      path: 'smoke.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_steady': { spawn_rate: 0 },
            'minecraft:emitter_lifetime_once': { active_time: 10 }
          }
        }
      }
    }
    const player = () => ({ play: vi.fn(), stop: vi.fn(), dispose: vi.fn() })

    it.each([1, 60])('ages a loop endpoint particle on the new cycle clock at %i fps', fps => {
      const { animator } = createAnimator()
      const runtime = new ParticleRuntime({ maxSubSteps: 60 })
      try {
        animator.setEffectLayer('editor', { runtime })
        animator.setParticleEffects(new Map([['smoke', smoke]]))
        animator.addAnimation('loop', {
          loop: true,
          animation_length: 1,
          particle_effects: { '1': { effect: 'smoke', bind_to_actor: false } }
        })
        animator.play('loop')
        for (let frame = 0; frame < fps; frame++) animator.tick(1 / fps)
        const [particle] = runtime.effects
        expect(particle?.timeSeconds).toBe(0)
        animator.tick(0.25)
        expect(particle?.timeSeconds).toBeCloseTo(0.25)
      } finally {
        runtime.dispose()
      }
    })

    it('lets a once clip’s final particle run to completion after the clip stops', () => {
      const { animator } = createAnimator()
      const runtime = new ParticleRuntime({ maxSubSteps: 60 })
      try {
        animator.setEffectLayer('editor', { runtime })
        animator.setParticleEffects(new Map([['smoke', smoke]]))
        animator.addAnimation('once', {
          animation_length: 1,
          particle_effects: { '1': { effect: 'smoke', bind_to_actor: false } }
        })
        animator.play('once')
        animator.tick(1)
        expect(runtime.effects.size).toBe(1)
        for (let i = 0; i < 12; i++) runtime.advance(1)
        expect(runtime.effects.size).toBe(0)
      } finally {
        runtime.dispose()
      }
    })

    it('spawns and plays what the clips a controller picks fire, apart from editor clips', () => {
      const { animator } = createAnimator()
      const events = collectEvents(animator)
      const editor = new ParticleRuntime({ maxSubSteps: 60 })
      const entity = new ParticleRuntime({ maxSubSteps: 60 })
      const editorSounds = player()
      const entitySounds = player()
      animator.setEffectLayer('editor', { runtime: editor })
      animator.setEffectLayer('editor', { player: editorSounds })
      animator.setEffectLayer('entity', { runtime: entity })
      animator.setParticleEffects(new Map([['smoke', smoke]]))
      animator.setEffectLayer('entity', { player: entitySounds })
      // A clip with nothing but a particle and a sound, which only a controller starts.
      animator.setEntity({
        definition: {
          description: {
            animations: { puff: 'animation.puff', root: 'controller.animation.root' },
            scripts: { animate: ['root'] }
          },
          controllers: {
            'controller.animation.root': { states: { default: { animations: ['puff'] } } }
          }
        },
        clips: {
          'animation.puff': {
            particle_effects: { '0': { effect: 'smoke', bind_to_actor: false } },
            sound_effects: { '0': { effect: 'hiss' } }
          }
        }
      })
      expect(animator.shouldTick).toBe(true)
      animator.tick(0.05)
      const puff = animator.getRestAnimation('animation.puff')!
      expect(entity.effects.size).toBe(1)
      expect(editor.effects.size).toBe(0)
      expect(entitySounds.play).toHaveBeenCalledWith('hiss', puff)
      expect(editorSounds.play).not.toHaveBeenCalled()
      expect(events).toMatchObject({ sounds: ['hiss'], particles: ['smoke'] })
      // Stopping or reloading editor clips leaves the entity's effects playing.
      animator.stopAll()
      animator.clearAnimations()
      expect(entitySounds.stop).not.toHaveBeenCalled()
      expect(entity.effects.size).toBe(1)
      // Leaving the entity stops what it started.
      animator.setEntity(null)
      expect(entitySounds.stop).toHaveBeenCalledWith(puff)
      expect(entity.effects.size).toBe(0)
      animator.dispose()
      expect(entitySounds.dispose).toHaveBeenCalledOnce()
    })

    function smokeController(sound?: string) {
      return {
        definition: {
          description: {
            animations: { root: 'controller.animation.root' },
            scripts: { animate: ['root'] }
          },
          controllers: {
            'controller.animation.root': {
              states: {
                default: { transitions: [{ angry: 'query.is_angry' }] },
                angry: {
                  particle_effects: [{ effect: 'smoke', bind_to_actor: false }],
                  ...(sound && { sound_effects: [{ effect: sound }] }),
                  transitions: [{ default: '!query.is_angry' }]
                }
              }
            }
          }
        },
        clips: {}
      }
    }
    it("fires a controller state's particles and sounds on entry and ends its particles on exit", () => {
      const { animator } = createAnimator()
      const runtime = new ParticleRuntime({ maxSubSteps: 60 })
      const sounds = player()
      animator.setEffectLayer('entity', { runtime })
      animator.setEffectLayer('entity', { player: sounds })
      animator.setEntity(smokeController('growl'), { is_angry: 1 })
      animator.tick(0.05)
      // Entered before its particle loaded: loading it starts it.
      expect(runtime.effects.size).toBe(0)
      expect(sounds.play).toHaveBeenCalledWith('growl', expect.any(Object))
      animator.setParticleEffects(new Map([['smoke', smoke]]))
      animator.particleEffectsLoaded(['smoke'])
      expect(runtime.effects.size).toBe(1)
      // Loading it again (an owner saved, a second layer) leaves the state's one particle.
      animator.particleEffectsLoaded(['smoke'])
      expect(runtime.effects.size).toBe(1)
      // A name that now finds another file (the owners changed) restarts with it.
      const [before] = runtime.effects
      animator.setParticleEffects(new Map([['smoke', { ...smoke, path: 'other.json' }]]))
      animator.particleEffectsLoaded(['smoke'])
      expect(runtime.effects.size).toBe(1)
      expect([...runtime.effects][0]).not.toBe(before)
      animator.setEntityScenario({ is_angry: 0 })
      animator.tick(0.05)
      expect(animator.getEntityRuntime()!.states).toEqual({
        'controller.animation.root': 'default'
      })
      expect(runtime.effects.size).toBe(0)
      animator.setEntityScenario({ is_angry: 1 })
      animator.tick(0.05)
      expect(runtime.effects.size).toBe(1)
      expect(sounds.play).toHaveBeenCalledTimes(2)
      animator.clearRuntime('entity', runtime)
      expect(animator.effects.entity.runtime).toBeUndefined()
    })

    it.each([
      [false, false],
      [true, false],
      [false, true],
      [true, true]
    ])(
      'refreshes particles on resume (previous document: %s, silent advance: %s)',
      (initial, silent) => {
        const { animator } = createAnimator()
        const runtime = new ParticleRuntime({ maxSubSteps: 60 })
        const sounds = player()
        animator.setEffectLayer('entity', { runtime })
        animator.setEffectLayer('entity', { player: sounds })
        if (initial) animator.setParticleEffects(new Map([['smoke', smoke]]))
        animator.setEntity(
          {
            definition: {
              description: {
                animations: { root: 'controller.animation.root' },
                scripts: { animate: [{ root: 'q.enabled' }] }
              },
              controllers: {
                'controller.animation.root': {
                  states: {
                    default: {
                      particle_effects: [{ effect: 'smoke', bind_to_actor: false }],
                      sound_effects: [{ effect: 'hiss' }]
                    }
                  }
                }
              }
            },
            clips: {}
          },
          { enabled: 1 }
        )
        animator.tick(0.05)
        const [before] = runtime.effects
        expect(runtime.effects.size).toBe(Number(initial))
        animator.setEntityScenario({ enabled: 0 })
        animator.tick(0.05)
        animator.setParticleEffects(new Map([['smoke', { ...smoke, path: 'other.json' }]]))
        animator.particleEffectsLoaded(['smoke'])
        expect([...runtime.effects]).toEqual(initial ? [before] : [])
        animator.setEntityScenario({ enabled: 1 })
        if (silent) animator.runEntity(0.1)
        animator.tick(0.05)
        expect(runtime.effects.size).toBe(1)
        expect([...runtime.effects][0]).not.toBe(before)
        expect(sounds.play).toHaveBeenCalledOnce()
        animator.dispose()
      }
    )

    it('does not drop state entry sounds when late particles resume with a full entry queue', () => {
      const { animator } = createAnimator()
      const sounds = player()
      animator.setEffectLayer('entity', { player: sounds })
      const names = Array.from({ length: 32 }, (_, i) => 'controller.' + i)
      const controllers = Object.fromEntries(
        names.map(name => [
          name,
          {
            states: {
              default: { sound_effects: [{ effect: name }], transitions: [{ ready: 'true' }] },
              ready: {}
            }
          }
        ])
      )
      animator.setEntity(
        {
          definition: {
            description: {
              scripts: {
                animate: [...names.map(name => ({ [name]: 'q.start' })), { smoke: 'q.enabled' }]
              }
            },
            controllers: {
              ...controllers,
              smoke: { states: { default: { particle_effects: [{ effect: 'smoke' }] } } }
            }
          },
          clips: {}
        },
        { enabled: 1 }
      )
      animator.tick(0.05)
      animator.setEntityScenario({ enabled: 0 })
      animator.tick(0.05)
      animator.setParticleEffects(new Map([['smoke', smoke]]))
      animator.particleEffectsLoaded(['smoke'])
      animator.setEntityScenario({ enabled: 1, start: 1 })
      animator.tick(0.05)
      expect(sounds.play).toHaveBeenCalledTimes(names.length)
      animator.dispose()
    })

    it("rewinds a state's particles to the age they had, and back to now", () => {
      const { animator } = createAnimator()
      const runtime = new ParticleRuntime({ maxSubSteps: 60 })
      animator.setEffectLayer('entity', { runtime })
      animator.setParticleEffects(new Map([['smoke', smoke]]))
      animator.setEntity(smokeController(), { is_angry: 0 })
      const frames = () => animator.getEntityRuntime()!.trace
      const stateAt = (state: string) =>
        frames().find(frame => frame.states['controller.animation.root'] === state)!.time
      for (let index = 0; index < 10; index++) animator.tick(0.05)
      animator.setEntityScenario({ is_angry: 1 })
      for (let index = 0; index < 10; index++) animator.tick(0.05)
      animator.setEntityScenario({ is_angry: 0 })
      for (let index = 0; index < 10; index++) animator.tick(0.05)
      const entered = stateAt('angry')
      expect(runtime.effects.size).toBe(0)

      // Before the state: none. While it ran: its particle, as old as the state was then.
      animator.rewindEntityParticles(stateAt('default'))
      expect(runtime.effects.size).toBe(0)
      animator.rewindEntityParticles(entered + 0.2)
      expect(runtime.effects.size).toBe(1)
      expect([...runtime.effects][0]!.timeSeconds).toBeCloseTo(0.2, 1)
      // Scrubbing on to another moment of the state ages the particle further.
      animator.rewindEntityParticles(entered + 0.3)
      expect(runtime.effects.size).toBe(1)
      expect([...runtime.effects][0]!.timeSeconds).toBeCloseTo(0.3, 1)
      // After the state ended: none again, and letting go shows the present.
      animator.rewindEntityParticles(frames().at(-1)!.time)
      expect(runtime.effects.size).toBe(0)
      animator.rewindEntityParticles(null)
      expect(runtime.effects.size).toBe(0)
      animator.clearRuntime('entity', runtime)
    })
  })

  describe('clip scenarios', () => {
    const clip = {
      loop: true,
      animation_length: 2,
      bones: {
        body: {
          position: [
            'query.modified_move_speed',
            'query.modified_distance_moved',
            'variable.lift + query.anim_time'
          ]
        }
      }
    } as never
    const scenario = {
      queries: (now: () => number) => ({
        modified_move_speed: 0,
        modified_distance_moved: () => now() * 3,
        anim_time: 99
      }),
      variables: { lift: 4 }
    }

    it('drives playback, seeking and sampled curves alike, and lets go', () => {
      const { animator } = createAnimator()
      animator.addAnimation('walk', clip)
      const walk = () => animator.getAnimation('walk')!
      const at = (time: number) => walk().sampleChannel('body', 'position', [time])[0]
      expect(at(0.5)).toEqual([1, 0.5, 0.5])

      animator.setClipScenario(scenario)
      expect(at(0.5)).toEqual([0, 1.5, 4.5])
      animator.seek('walk', 0.5)
      const position = animator.getModel().getBoneMap().get('body')!.position
      const sought = position.toArray()
      animator.stop()
      animator.seek('walk', 0)
      animator.play('walk')
      animator.tick(0.5)
      position.toArray().forEach((value, axis) => expect(value).toBeCloseTo(sought[axis]!))

      // A clip edited or added later runs under it too.
      animator.upsertAnimation('walk', clip)
      expect(at(1)).toEqual([0, 3, 5])
      const { animator: next } = createAnimator()
      next.restoreEffects(animator.takeEffects())
      next.addAnimation('walk', clip)
      expect(next.getAnimation('walk')!.sampleChannel('body', 'position', [1])[0]).toEqual([
        0, 3, 5
      ])

      animator.setClipScenario(null)
      expect(at(0.5)).toEqual([1, 0.5, 0.5])
    })

    it('shows the pose again under the new scenario, but leaves a bind pose alone', () => {
      const { animator, bones } = createAnimator()
      animator.addAnimation('walk', clip)
      animator.seek('walk', 1)
      animator.setClipScenario(scenario)
      expect(bones.get('body')!._position[1]).toBeCloseTo(3)
      animator.resetToBindPose()
      animator.setClipScenario(null)
      expect(bones.get('body')!._position[1]).toBe(0)
    })

    it("runs the entity's scripts on the clip's clock, the same played or sought", () => {
      const { animator, bones } = createAnimator()
      const scripted = {
        loop: true,
        animation_length: 1,
        bones: {
          body: { position: ['variable.total', 'variable.swing', 'variable.pose.lift ?? -1'] }
        }
      } as never
      const queries = () => ({ modified_move_speed: 2 })
      const scripts = {
        initialize: ['variable.total = 1;', 'variable.pose.lift = 3;'],
        pre_animation: [
          'variable.total = variable.total + query.delta_time;',
          'variable.swing = query.life_time * query.modified_move_speed / variable.gliding_speed_value;'
        ]
      }
      animator.setClipScenario({ queries, variables: {}, scripts })
      animator.addAnimation('walk', scripted)
      const walk = animator.getAnimation('walk')!
      const at = (time: number) => walk.sampleChannel('body', 'position', [time])[0]!
      const expectPose = (pose: readonly number[], expected: number[]) =>
        expected.forEach((value, axis) => expect(pose[axis]).toBeCloseTo(value))
      expectPose(at(0.51), [1.51, 1.02, 3])
      // Earlier again: what the scripts add up starts over.
      expectPose(at(0.1), [1.1, 0.2, 3])

      animator.play('walk')
      for (let frame = 0; frame < 7; frame++) animator.tick(0.2)
      // Sampling a curve meanwhile leaves the playing clip where it is, past a loop.
      expectPose(at(0.25), [1.25, 0.5, 3])
      animator.tick(0.2)
      expect(Math.abs(bones.get('body')!._position[0])).toBeCloseTo(2.6)
      expect(bones.get('body')!._position[1]).toBeCloseTo(3.2)

      // Held over the scripts, then theirs again; gone with the scripts.
      animator.setClipScenario({ queries, variables: { total: 9 }, scripts })
      expectPose(at(0.5), [9, 1, 3])
      animator.setClipScenario({ queries, variables: {}, scripts })
      expectPose(at(0.5), [1.5, 1, 3])
      animator.setClipScenario({ queries, variables: {} })
      expectPose(at(0.5), [0, 0, -1])
    })

    it('bounds a forward seek from an initialized script to the latest minute', () => {
      const { animator } = createAnimator()
      let runs = 0
      animator.setClipScenario({
        queries: () => ({ step: () => ++runs }),
        variables: {},
        scripts: { pre_animation: ['v.count=q.step; v.time=q.life_time;'] }
      })
      animator.addAnimation('long', {
        animation_length: 3600,
        bones: { body: { position: [0, 'v.time', 0] } }
      })
      animator.seek('long', 0)
      runs = 0
      animator.seek('long', 3600)
      expect(runs).toBe(3600)
      expect(animator.getModel().getBoneMap().get('body')!.position.y).toBe(3600)
    })

    it('preserves a write through a previous alias during fractional playback', () => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: { pre_animation: ['v.a=[(v.a[0]??0)+1,0];'] }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.a[0]', 0] } }
      })
      const clip = animator.getAnimation('step')!
      animator.seek('step', 0.1)
      clip.executeMolang('v.backup=v.a;')
      animator.seek('step', 0.105)
      clip.executeMolang('v.backup[1]=42;')
      animator.seek('step', 0.2)
      expect(clip.executeMolang('v.backup[1]')).toBe(42)
    })

    it.each([
      ['v.a[1]', 'v.a[0]'],
      ['v.pose.lift', 'v.pose.ids[0]']
    ])('leaves %s intact when a script owns only %s', (other, target) => {
      const { animator } = createAnimator()
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, target, 0] } }
      })
      const clip = animator.getAnimation('step')!
      clip.executeMolang(other + '=42;')
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: { pre_animation: [target + '=1;'] }
      })
      animator.seek('step', 0.1)
      expect(clip.executeMolang(other)).toBe(42)
      clip.executeMolang(other + '=43;')
      animator.setClipScenario(null)
      expect(clip.executeMolang(other)).toBe(43)
      expect(clip.executeMolang(target)).toBe(0)
    })

    it.each([true, false])(
      'keeps new scenario values after a partial indexed step (retain scripts %s)',
      retain => {
        const { animator } = createAnimator()
        const scripts = { pre_animation: ['v.a[0]=1;'] }
        const queries = () => ({})
        animator.setClipScenario({ queries, variables: {}, scripts })
        animator.addAnimation('step', {
          animation_length: 1,
          bones: { body: { position: [0, 'v.lift', 0] } }
        })
        animator.seek('step', 0.105)
        animator.setClipScenario({
          queries,
          variables: { lift: 42 },
          scripts: retain ? scripts : undefined
        })
        animator.seek('step', 0.2)
        expect(animator.getAnimation('step')!.executeMolang('v.lift')).toBe(42)
      }
    )

    it.each(['v.x=1;', 'q.life_time > 0.1 && q.life_time < 0.11 ? v.a=[[43]];'])(
      'keeps a clip truncation after a partial step running %s',
      line => {
        const { animator } = createAnimator()
        animator.setClipScenario({
          queries: () => ({}),
          variables: {},
          scripts: { initialize: ['v.a=[[42]];'], pre_animation: [line] }
        })
        animator.addAnimation('step', {
          animation_length: 1,
          bones: { body: { position: [0, 'v.a[0][0]', 0] } }
        })
        const clip = animator.getAnimation('step')!
        animator.seek('step', 0.105)
        clip.executeMolang('v.a[0].length=0;')
        animator.seek('step', 0.2)
        expect(clip.executeMolang('v.a[0].length')).toBe(0)
      }
    )

    it.each(['amount', 'slice'])('restores named array member %s after sampling', name => {
      const { animator } = createAnimator()
      const target = 'v.a[0].' + name
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: {
          initialize: ['v.a=[[1]]; ' + target + '=2;'],
          pre_animation: ['q.life_time>0.15 ? ' + target + '=42;']
        }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, target, 0] } }
      })
      const clip = animator.getAnimation('step')!
      animator.seek('step', 0.1)
      expect(clip.sampleChannel('body', 'position', [0.2])[0]?.[1]).toBe(42)
      expect(clip.executeMolang(target)).toBe(2)
    })

    it('keeps a clip write to an index appended by a partial step', () => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: {
          initialize: ['v.a=[1];'],
          pre_animation: ['q.life_time > 0.1 && q.life_time < 0.11 ? v.a[1]=7;']
        }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.a[1]', 0] } }
      })
      const clip = animator.getAnimation('step')!
      animator.seek('step', 0.105)
      clip.executeMolang('v.a[1]=42;')
      animator.seek('step', 0.2)
      expect(clip.executeMolang('v.a[1]')).toBe(42)
    })

    it('rewinds script indices when the clip names an array member pop', () => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: { initialize: ['v.a=[1];'], pre_animation: ['v.a[1]=7;'] }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.a[1]', 0] } }
      })
      const clip = animator.getAnimation('step')!
      animator.seek('step', 0.1)
      clip.executeMolang('v.a.pop=42;')
      animator.seek('step', 0)
      expect(clip.executeMolang('v.a[1]')).toBe(7)
    })

    it('restores array elements truncated by a sampled script', () => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: {
          initialize: ['v.a=[[42]];'],
          pre_animation: ['q.life_time > 0.15 ? v.a[0].length=0;']
        }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.a[0][0]', 0] } }
      })
      const clip = animator.getAnimation('step')!
      animator.seek('step', 0.1)
      expect(clip.sampleChannel('body', 'position', [0.2])[0]?.[1]).toBe(0)
      expect(clip.executeMolang('v.a[0][0]')).toBe(42)
    })

    it('does not write unchanged values back to read-only query arrays', () => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({ data: () => Object.freeze([42]) }),
        variables: {},
        scripts: { initialize: ['v.a=q.data;'] }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.a[0]', 0] } }
      })
      const clip = animator.getAnimation('step')!
      animator.seek('step', 0.1)
      expect(clip.sampleChannel('body', 'position', [0.2])[0]?.[1]).toBe(42)
    })

    it('does not claim clip indices only written while sampling', () => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: { pre_animation: ['v.a[0]=1; q.life_time > 0.15 ? v.a[1]=7;'] }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.a[1]', 0] } }
      })
      const clip = animator.getAnimation('step')!
      animator.seek('step', 0.1)
      clip.executeMolang('v.a[1]=42;')
      expect(clip.sampleChannel('body', 'position', [0.2])[0]?.[1]).toBe(7)
      animator.setClipScenario(null)
      expect(clip.executeMolang('v.a[1]')).toBe(42)
    })

    it('restores the array length when rewinding an appended script index', () => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: { pre_animation: ['v.a[0]=1; q.life_time > 0.15 ? v.a[1]=7;'] }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.a[0]', 0] } }
      })
      const clip = animator.getAnimation('step')!
      animator.seek('step', 0.2)
      expect(clip.executeMolang('v.a.length')).toBe(2)
      animator.seek('step', 0.1)
      expect(clip.executeMolang('v.a.length')).toBe(1)
    })

    it('can snapshot indexed writes that reference their own array', () => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: { initialize: ['v.ids[0]=0;'], pre_animation: ['v.ids[1]=v.ids;'] }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.ids[0]', 0] } }
      })
      animator.seek('step', 0.1)
      const clip = animator.getAnimation('step')!
      expect(clip.sampleChannel('body', 'position', [0.5])[0]?.[1]).toBe(0)
    })

    it.each([
      'v.ids[0] = (v.ids[0] ?? 0) + 1;',
      "v['ids'][0] = (v.ids[0] ?? 0) + 1;",
      'v[v.key][0] = (v.ids[0] ?? 0) + 1;',
      'v.ids[v.slot[0]] = (v.ids[0] ?? 0) + 1;',
      'v.flags[0] ? v.ids[0] = (v.ids[0] ?? 0) + 1;',
      'for_each(v.ids[0], [(v.ids[0] ?? 0) + 1], {break;});'
    ])('restores indexed script writes at %s after curve samples and backwards seeks', line => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: {
          initialize: ["v.slot[0] = 0; v.flags[0] = 1; v.key='ids';"],
          pre_animation: [line]
        }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.ids[0]', 0] } }
      })
      animator.seek('step', 0.1)
      const clip = animator.getAnimation('step')!
      expect(clip.executeMolang('v.ids[0]')).toBe(7)
      expect(clip.sampleChannel('body', 'position', [0.5])[0]?.[1]).toBe(31)
      expect(clip.executeMolang('v.ids[0]')).toBe(7)
      animator.seek('step', 0)
      expect(clip.executeMolang('v.ids[0]')).toBe(1)
    })

    it('clears initialization targets before the first script run', () => {
      const { animator } = createAnimator()
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.x', 0] } }
      })
      const clip = animator.getAnimation('step')!
      clip.executeMolang('v.x=42;')
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: { initialize: ['v.x=(v.x??0)+1;'] }
      })
      animator.seek('step', 0.1)
      expect(clip.executeMolang('v.x')).toBe(1)
      animator.seek('step', 0)
      expect(clip.executeMolang('v.x')).toBe(1)
    })

    it('keeps a clip write when a fractional script replaces an array', () => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: { pre_animation: ['v.a=[(v.a[0]??0)+1, v.a[1]??0];'] }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.a[0]', 0] } }
      })
      const clip = animator.getAnimation('step')!
      animator.seek('step', 0.105)
      clip.executeMolang('v.a[1]=42;')
      animator.seek('step', 0.2)
      expect(clip.executeMolang('v.a[1]')).toBe(42)
    })

    it('initializes dotted paths after earlier lines establish aliases', () => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: { initialize: ['v.pose.ids[0]=2;', 'v.alias=v.pose;', 'v.alias.ids[0]=5;'] }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.pose.ids[0]', 0] } }
      })
      animator.seek('step', 0.1)
      expect(animator.getAnimation('step')!.executeMolang('v.pose.ids[0]')).toBe(5)
    })

    it.each([0.1, 0.105])('preserves shared values after clip writes at %s', time => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: { initialize: ['v.a[0]=0; v.ids[0]=v.a;'], pre_animation: ['v.a[0]=v.a[0]+1;'] }
      })
      animator.addAnimation('step', {
        animation_length: 1,
        bones: { body: { position: [0, 'v.ids[0][0]', 0] } }
      })
      animator.seek('step', time)
      const clip = animator.getAnimation('step')!
      clip.executeMolang('v.ids[1]=42;')
      animator.seek('step', 0.2)
      expect(clip.executeMolang('v.a[0]')).toBe(13)
      expect(clip.executeMolang('v.ids[0][0]')).toBe(13)
      expect(clip.executeMolang('v.ids[1]')).toBe(42)
    })

    it('samples a minute of nested array writes without exhausting the call stack', () => {
      const { animator } = createAnimator()
      animator.setClipScenario({
        queries: () => ({}),
        variables: {},
        scripts: { pre_animation: ['v.ids[0]=[v.ids[0]]; v.ids[1]=(v.ids[1] ?? 0)+1;'] }
      })
      animator.addAnimation('step', {
        animation_length: 61,
        bones: { body: { position: [0, 'v.ids[1]', 0] } }
      })
      animator.seek('step', 60)
      const clip = animator.getAnimation('step')!
      expect(clip.sampleChannel('body', 'position', [0])[0]?.[1]).toBe(1)
      expect(clip.executeMolang('v.ids[1]')).toBe(3601)
    })

    it('keeps what a clip writes, and does not replay a long run for a new value', () => {
      const { animator } = createAnimator()
      let runs = 0
      const queries = () => ({ step: () => (runs++, 1) })
      const scripts = {
        initialize: ['variable.flash = 0;', 'variable.count = 0;'],
        pre_animation: ['variable.count = variable.count + query.step;']
      }
      animator.setClipScenario({ queries, variables: {}, scripts })
      animator.addAnimation('walk', {
        loop: true,
        animation_length: 1,
        bones: { body: { position: ['variable.flash', 'variable.count', 0] } }
      } as never)
      const walk = animator.getAnimation('walk')!
      animator.play('walk')
      animator.tick(0.1)
      walk.executeMolang('variable.flash = 1;')
      walk.sampleChannel('body', 'position', [0.5])
      animator.tick(0.1)
      const position = animator.getModel().getBoneMap().get('body')!.position
      expect(Math.abs(position.x)).toBe(1)
      // From the start again, it was not written yet.
      animator.seek('walk', 0)
      expect(Math.abs(position.x)).toBe(0)

      animator.play('walk')
      for (let second = 0; second < 70; second++) animator.tick(1)
      const count = position.y
      runs = 0
      animator.setClipScenario({ queries, variables: {}, scripts })
      animator.tick(0.1)
      expect(runs).toBeLessThan(20)
      expect(position.y).toBeGreaterThan(count)
    })
  })
})
