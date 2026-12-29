import { BILLBOARD_STRIDE } from '@salpland/pyrosome/billboards'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { it } from 'vite-plus/test'
import { PerspectiveCamera } from '@salpland/scene'
import { ParticleRuntime } from '../src/runtime'

// Manual paired-process probe; ordinary unit-test runs skip timing work.
it.skipIf(!process.env.SALP_PARTICLE_PROBE_OUTPUT)(
  'measures complete synchronous particle frames',
  async () => {
    const variant = process.env.SALP_PARTICLE_PROBE_MODE
    if (variant !== 'baseline' && variant !== 'candidate') throw new Error('Invalid probe mode')
    const results = []
    for (const count of [16, 1000, 5000]) {
      for (const motion of ['coherent', 'camera-jump', 'churn']) {
        const texture = {
          imageData: { data: new Uint8Array([255, 255, 255, 255]), width: 1, height: 1 }
        }
        const runtime = new ParticleRuntime({
          seed: 4219,
          maxParticles: count,
          maxSubSteps: 1,
          assets: { resolveTexture: () => texture }
        })
        const camera = new PerspectiveCamera()
        camera.position.set(20, 10, -30)
        runtime.setCamera(camera)
        const instance = runtime.attachEffect(
          { autoStart: false },
          {
            path: 'sorting-probe.json',
            source: {
              particle_effect: {
                description: {
                  basic_render_parameters: { material: 'particles_blend', texture: 'bench' }
                },
                components: {
                  ...(motion === 'churn'
                    ? {
                        'minecraft:emitter_rate_steady': {
                          spawn_rate: count * 2,
                          max_particles: count
                        }
                      }
                    : { 'minecraft:emitter_rate_instant': { num_particles: count } }),
                  'minecraft:emitter_lifetime_once': { active_time: 10000 },
                  'minecraft:particle_lifetime_expression': {
                    max_lifetime: motion === 'churn' ? 1 : 10000
                  },
                  'minecraft:emitter_shape_sphere': { radius: 2, direction: 'outwards' },
                  'minecraft:particle_initial_speed': motion === 'coherent' ? 0.01 : 10,
                  'minecraft:particle_appearance_billboard': {
                    size: [0.25, 0.25],
                    facing_camera_mode: 'rotate_xyz'
                  }
                }
              }
            }
          }
        )
        if (variant === 'baseline') {
          const ordered = []
          // The original #287 copy-and-sort algorithm in the same production frame.
          instance.renderOrder = {
            indices(_n, _capacity, position) {
              const active = instance.arena.activeParticles
              ordered.length = active.length
              for (let index = 0; index < active.length; index++) ordered[index] = active[index]
              ordered.sort(
                (left, right) =>
                  right.worldPosition.distanceToSquared(position) -
                  left.worldPosition.distanceToSquared(position)
              )
              const indices = (this.order ??= new Uint32Array(_capacity))
              if (indices.length < active.length) this.order = new Uint32Array(_capacity)
              for (let i = 0; i < ordered.length; i++) this.order[i] = ordered[i].activeIndex
              return this.order
            }
          }
        }
        await instance.play()
        let frameIndex = 0
        const advance = () => {
          if (motion === 'camera-jump' && frameIndex % 10 === 0) {
            camera.position.set(
              Math.sin(frameIndex * 1.7) * 40,
              Math.cos(frameIndex * 0.7) * 30,
              Math.cos(frameIndex * 1.3) * 40
            )
          }
          frameIndex++
          runtime.advance(1 / 60)
        }
        for (let frame = 0; frame < 200; frame++) advance()
        const frames = count >= 5000 ? 10 : 40
        const samples = []
        const cpuSamples = []
        for (let sample = 0; sample < 15; sample++) {
          const start = performance.now()
          const cpuStart = process.cpuUsage()
          for (let frame = 0; frame < frames; frame++) advance()
          samples.push((performance.now() - start) / frames)
          const cpu = process.cpuUsage(cpuStart)
          cpuSamples.push((cpu.user + cpu.system) / 1000 / frames)
        }
        const hash = createHash('sha256')
        const batch = instance.billboardBatch
        const meshCount = batch.count
        hash.update(
          Buffer.from(batch.data.buffer, batch.data.byteOffset, meshCount * BILLBOARD_STRIDE * 4)
        )
        results.push({
          count,
          motion,
          samples,
          cpuSamples,
          medianMs: [...samples].sort((a, b) => a - b)[7],
          digest: hash.digest('hex'),
          meshCount
        })
        runtime.dispose()
      }
    }
    writeFileSync(
      process.env.SALP_PARTICLE_PROBE_OUTPUT,
      JSON.stringify({ variant, node: process.version, results }, null, 2)
    )
  },
  120000
)
