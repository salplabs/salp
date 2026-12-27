import {
  DataTexture,
  Group,
  InstancedMesh,
  Matrix4,
  PerspectiveCamera,
  RGBAFormat,
  Scene,
  Texture,
  UnsignedByteType,
  Vector3
} from 'three'
import { describe, expect, it, vi } from 'vite-plus/test'
import { ParticleRuntime } from '@salpland/particle-renderer/three'
import { Model } from '../Model'
import { ParticleEffect } from './ParticleEffect'

const documentFor = (path: string) => ({
  path,
  source: {
    particle_effect: {
      description: { identifier: path }
    }
  }
})

function createAnimation() {
  const modelRoot = new Group()
  const locator = new Group()
  const runtime = new ParticleRuntime({ maxSubSteps: 60 })
  const effects = new Map([
    ['root_effect', documentFor('root_effect.json')],
    ['locator_effect', documentFor('locator_effect.json')],
    ['world_effect', documentFor('world_effect.json')],
    ['smoke', documentFor('smoke.json')]
  ])
  const animator = {
    particleRuntimeFor: () => runtime,
    particleEffectFor: (_clip: object, name: string) => effects.get(name),
    getModel: () => ({
      getGroup: () => modelRoot,
      getLocator: (name: string) => (name === 'effect_locator' ? locator : undefined)
    })
  }
  return {
    animation: {
      currentTime: 0,
      getAnimator: () => animator,
      executeMolang: vi.fn()
    },
    modelRoot,
    locator,
    runtime
  }
}

function locatorModel() {
  class TestModel extends Model {
    protected override async loadTexture() {
      const texture = new Texture()
      texture.image = { width: 16, height: 16 }
      return texture
    }
  }
  return new TestModel(
    {
      bones: [
        {
          name: 'root',
          pivot: [0, 10, 0],
          locators: { effect_locator: [0, 20, 0] }
        }
      ]
    },
    ''
  )
}

function whitePixel() {
  const texture = new DataTexture(
    new Uint8Array([255, 255, 255, 255]),
    1,
    1,
    RGBAFormat,
    UnsignedByteType
  )
  texture.needsUpdate = true
  return texture
}

function locatorRuntime() {
  const particleTexture = whitePixel()
  return new ParticleRuntime({
    maxSubSteps: 60,
    assets: { resolveTexture: () => particleTexture }
  })
}
describe('Bedrock particle animation effects', () => {
  it('anchors actor-bound effects to the model root and locator effects to their locator', () => {
    const { animation, modelRoot, locator, runtime } = createAnimation()
    const effects = new ParticleEffect(animation as never, {
      '0': { effect: 'root_effect' },
      '1': { effect: 'locator_effect', locator: 'effect_locator' }
    })

    effects.tick()
    effects.flushPending()
    expect(runtime.effects).toHaveLength(1)
    expect(modelRoot.children).toHaveLength(1)

    ;(animation as { currentTime: number }).currentTime = 1
    effects.tick()
    effects.flushPending()
    expect(runtime.effects).toHaveLength(2)
    expect(locator.children).toHaveLength(1)

    effects.dispose()
    expect(runtime.effects).toHaveLength(0)
  })

  it('spawns locator-bound particles at the final locator height for the frame', () => {
    const modelRoot = new Group()
    const locator = new Group()
    modelRoot.add(locator)
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const document = {
      path: 'height.json',
      source: {
        particle_effect: {
          description: { identifier: 'height' },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_initial_speed': 0,
            'minecraft:particle_appearance_billboard': {
              facing_camera_mode: 'emitter_transform_xy',
              size: [1, 1]
            }
          }
        }
      }
    }
    const animator = {
      particleRuntimeFor: () => runtime,
      particleEffectFor: () => document,
      getModel: () => ({
        getGroup: () => modelRoot,
        getLocator: () => locator
      })
    }
    const animation = {
      currentTime: 0,
      getAnimator: () => animator,
      executeMolang: vi.fn()
    }
    const effects = new ParticleEffect(animation as never, {
      '0': { effect: 'height', locator: 'effect_locator' }
    })

    locator.position.y = 2
    effects.tick()
    expect(runtime.effects).toHaveLength(0)

    // The animation stack applies its final bone/locator transform here.
    locator.position.y = 5
    effects.flushPending()
    const instance = [...runtime.effects][0]
    expect(instance!.particles[0]!.worldPosition.y).toBeCloseTo(5, 5)
    const beforeCameraMove = instance!.particles[0]!.worldQuaternion.clone()
    const camera = new PerspectiveCamera(70, 1, 0.1, 100)
    camera.position.set(2, 1, 4)
    runtime.setCamera(camera)
    camera.position.set(-3, 2, 1)
    runtime.setCamera(camera)
    expect(Math.abs(beforeCameraMove.dot(instance!.particles[0]!.worldQuaternion))).toBeCloseTo(
      1,
      5
    )

    effects.dispose()
    runtime.dispose()
  })

  it('uses the actual model locator world position without pixel-space inflation', async () => {
    const model = locatorModel()
    await model.create()
    model.getGroup().updateMatrixWorld(true)
    const locator = model.getLocator('effect_locator')!
    const runtime = locatorRuntime()
    const scene = new Scene()
    scene.add(model.getGroup())
    runtime.renderRoot.position.set(3, 7, -2)
    runtime.renderRoot.rotation.set(0.2, -0.3, 0.1)
    scene.add(runtime.renderRoot)
    const document = {
      path: 'model-height.json',
      source: {
        particle_effect: {
          description: {
            identifier: 'model-height',
            basic_render_parameters: { texture: 'particle' }
          },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_initial_speed': 0,
            'minecraft:particle_appearance_billboard': {
              facing_camera_mode: 'emitter_transform_xy',
              size: [1, 1]
            }
          }
        }
      }
    }
    const animator = model.animator
    animator.setupParticleRuntime(runtime)
    animator.setParticleEffects(new Map([['model-height', document]]))
    const animation = {
      currentTime: 0,
      getAnimator: () => animator,
      executeMolang: vi.fn()
    }
    const effects = new ParticleEffect(animation as never, {
      '0': { effect: 'model-height', locator: 'effect_locator' }
    })

    effects.tick()
    effects.flushPending()
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    scene.updateMatrixWorld(true)
    const instance = [...runtime.effects][0]
    const locatorPosition = locator.getWorldPosition(new Vector3())
    expect(instance!.particles[0]!.worldPosition.toArray()).toEqual(locatorPosition.toArray())
    const batch = instance!.renderNode.children[0] as InstancedMesh
    const localMatrix = new Matrix4()
    batch.getMatrixAt(0, localMatrix)
    const renderedPosition = new Vector3()
      .setFromMatrixPosition(localMatrix)
      .applyMatrix4(instance!.renderNode.matrixWorld)
    expect(renderedPosition.x).toBeCloseTo(locatorPosition.x, 5)
    expect(renderedPosition.y).toBeCloseTo(locatorPosition.y, 5)
    expect(renderedPosition.z).toBeCloseTo(locatorPosition.z, 5)

    effects.dispose()
    model.dispose()
    runtime.dispose()
  })

  it('uses the final animated locator matrix for an Animator particle event', async () => {
    const model = locatorModel()
    await model.create()
    const runtime = locatorRuntime()
    model.animator.setupParticleRuntime(runtime)
    model.animator.setParticleEffects(
      new Map([
        [
          'animated-height',
          {
            path: 'animated-height.json',
            source: {
              particle_effect: {
                description: {
                  identifier: 'animated-height',
                  basic_render_parameters: { texture: 'particle' }
                },
                components: {
                  'minecraft:emitter_rate_instant': { num_particles: 1 },
                  'minecraft:particle_initial_speed': 0,
                  'minecraft:particle_appearance_billboard': {
                    facing_camera_mode: 'emitter_transform_xy',
                    size: [1, 1]
                  }
                }
              }
            }
          }
        ]
      ])
    )
    model.animator.addAnimation('animated-clip', {
      loop: true,
      animation_length: 1,
      bones: {
        root: { position: { '0': [0, 0, 0], '0.05': [0, -10, 0] } }
      },
      particle_effects: { '0.05': { effect: 'animated-height', locator: 'effect_locator' } }
    })

    try {
      model.animator.play('animated-clip')
      model.animator.tick(0.05)

      const instance = [...runtime.effects][0]
      const locatorPosition = model.getLocator('effect_locator')!.getWorldPosition(new Vector3())
      // Locator offsets are bone-local (pivot-relative), matching Blockbench /
      // bridge-core. Rest pose is pivot 10 + offset 20; the clip then subtracts 10.
      expect(locatorPosition.y).toBeCloseTo(20, 5)
      expect(instance!.particles[0]!.worldPosition.toArray()).toEqual(locatorPosition.toArray())
    } finally {
      model.dispose()
      runtime.dispose()
    }
  })

  it('removes effects exactly once during reset and viewer teardown', () => {
    const { animation, runtime } = createAnimation()
    const effects = new ParticleEffect(animation as never, { '0': { effect: 'smoke' } })

    effects.tick()
    effects.flushPending()
    expect(runtime.effects).toHaveLength(1)

    effects.reset()
    expect(runtime.effects).toHaveLength(0)
    effects.dispose()
    expect(runtime.effects).toHaveLength(0)
  })

  it('places unbound effects in the runtime render root', () => {
    const { animation, modelRoot, runtime } = createAnimation()
    const effects = new ParticleEffect(animation as never, {
      '0': { effect: 'world_effect', bind_to_actor: false }
    })

    effects.tick()
    effects.flushPending()
    expect(modelRoot.children).toHaveLength(0)
    expect(runtime.renderRoot.children).toHaveLength(1)
    effects.dispose()
  })

  it('clears active effects when the cursor is seeked', () => {
    const { animation, runtime } = createAnimation()
    const effects = new ParticleEffect(animation as never, { '0': { effect: 'smoke' } })

    effects.tick()
    effects.flushPending()
    expect(runtime.effects).toHaveLength(1)
    effects.seek(0)
    expect(runtime.effects).toHaveLength(0)
    effects.dispose()
  })

  it('follows an animation clock and rebuilds particle age on scrubbing', async () => {
    const { animation, runtime } = createAnimation()
    const effects = new ParticleEffect(animation as never, {
      '0.5': { effect: 'smoke' }
    })

    ;(animation as { currentTime: number }).currentTime = 0.6
    effects.tick()
    effects.flushPending()
    effects.advanceTo(0.6)
    const first = [...runtime.effects][0]
    expect(first!.timeSeconds).toBeCloseTo(0.1, 5)

    // No animation tick means no particle clock advance while paused.
    effects.advanceTo(0.6)
    expect(first!.timeSeconds).toBeCloseTo(0.1, 5)
    effects.advanceTo(0.9)
    expect(first!.timeSeconds).toBeCloseTo(0.4, 5)

    // A custom animation clock can move backward; the graph must be rebuilt
    // instead of merely resetting bookkeeping around an old particle age.
    runtime.advanceTo(first!.clock!, 0.25)
    expect(runtime.effects).toHaveLength(0)

    effects.resync(0.75)
    const rebuiltImmediately = [...runtime.effects][0]
    expect(rebuiltImmediately!.timeSeconds).toBeCloseTo(0.25, 5)
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const rebuilt = [...runtime.effects][0]
    expect(runtime.effects).toHaveLength(1)
    expect(rebuilt!.timeSeconds).toBeCloseTo(0.25, 5)
    expect(effects.consumeRecent()).toEqual([])

    effects.resync(0.25)
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(runtime.effects).toHaveLength(0)
    effects.dispose()
    runtime.dispose()
  })

  it('uses the particle runtime fixed step while rebuilding a scrubbed effect', () => {
    const modelRoot = new Group()
    const runtime = new ParticleRuntime({ fixedStep: 0.1, maxSubSteps: 60 })
    const document = {
      path: 'accelerated.json',
      source: {
        particle_effect: {
          description: { identifier: 'accelerated.json' },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:emitter_lifetime_once': { active_time: 10 },
            'minecraft:particle_initial_speed': 0,
            'minecraft:particle_motion_dynamic': { linear_acceleration: [0, 10, 0] },
            'minecraft:particle_lifetime': { max_lifetime: 10 }
          }
        }
      }
    }
    const animator = {
      particleRuntimeFor: () => runtime,
      particleEffectFor: () => document,
      getModel: () => ({ getGroup: () => modelRoot, getLocator: () => undefined })
    }
    const animation = {
      currentTime: 0,
      getAnimator: () => animator,
      executeMolang: vi.fn()
    }
    const effects = new ParticleEffect(animation as never, { '0': { effect: 'accelerated' } })

    effects.resync(0.25)
    const instance = [...runtime.effects][0]
    expect(instance!.timeSeconds).toBeCloseTo(0.25, 5)
    expect(instance!.particles[0]!.worldPosition.y).toBeCloseTo(6.8, 5)
    effects.dispose()
    runtime.dispose()
  })

  it('does not expose a fallback batch while a model animation particle loads', async () => {
    let resolveTexture!: (texture: DataTexture) => void
    const pendingTexture = new Promise<DataTexture>(resolve => {
      resolveTexture = resolve
    })
    const runtime = new ParticleRuntime({ assets: { resolveTexture: () => pendingTexture } })
    const modelRoot = new Group()
    const animationDocument = {
      path: 'animation-effect.json',
      source: {
        particle_effect: {
          description: { identifier: 'animation-effect.json' },
          components: { 'minecraft:emitter_rate_instant': { num_particles: 1 } }
        }
      }
    }
    const animator = {
      particleRuntimeFor: () => runtime,
      particleEffectFor: () => animationDocument,
      getModel: () => ({ getGroup: () => modelRoot, getLocator: () => undefined })
    }
    const animation = {
      currentTime: 0,
      getAnimator: () => animator,
      executeMolang: vi.fn()
    }
    const effects = new ParticleEffect(animation as never, { '0': { effect: 'animation-effect' } })

    effects.tick()
    effects.flushPending()
    const instance = [...runtime.effects][0]
    expect(instance!.renderNode.children).toHaveLength(0)
    expect(instance!.renderNode.visible).toBe(false)

    const texture = whitePixel()
    resolveTexture(texture)
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(instance!.renderNode.children).toHaveLength(1)
    expect(instance!.renderNode.visible).toBe(true)
    expect((instance!.renderNode.children[0] as InstancedMesh).count).toBe(1)

    effects.dispose()
    runtime.dispose()
  })
})
