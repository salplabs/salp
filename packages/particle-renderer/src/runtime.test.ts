import { expandBillboardBounds } from './particleRendering'
import { describe, expect, it, vi } from 'vite-plus/test'
import { Box3, Group, PerspectiveCamera, Quaternion, Vector3 } from '@salplabs/scene'
import { Molang } from '@salplabs/molang'
import { ParticleRuntime } from './runtime'
import type { ParticleDocument } from './types'
import { resolveFallbackCollision, SweepScratch } from './emitter/update'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from './units'

function document(path: string, dependencies: string[] = [], texture?: string) {
  return {
    path,
    dependencies,
    source: {
      particle_effect: {
        description: {
          identifier: path,
          basic_render_parameters: texture ? { texture } : undefined
        },
        components: {
          'minecraft:emitter_rate_steady': { spawn_rate: 0, max_particles: 8 },
          'minecraft:emitter_lifetime_once': { active_time: 10 }
        }
      }
    }
  }
}

it('fits signed and rotated billboard extents to the four rendered corners', () => {
  const q = new Quaternion(0.7, -0.2, 0.55, 0.35).normalize()
  const data = new Float32Array([1, 2, -3, ...q.toArray(), -4, 2, 1, 1, 1, 1, 0, 0, 1, 1])
  const bounds = new Box3(),
    expected = new Box3()
  expandBillboardBounds(bounds, data, 1)
  for (const x of [-4, 4])
    for (const y of [-2, 2])
      expected.expandByPoint(new Vector3(x, y, 0).applyQuaternion(q).add(new Vector3(1, 2, -3)))
  expect(bounds.min.distanceTo(expected.min)).toBeLessThan(1e-6)
  expect(bounds.max.distanceTo(expected.max)).toBeLessThan(1e-6)
})

describe('ParticleRuntime', () => {
  it('checks lighting support again when replacing a document', async () => {
    const runtime = new ParticleRuntime()
    try {
      const plain = document('light.json')
      const lit = {
        source: {
          particle_effect: { components: { 'minecraft:particle_appearance_lighting': {} } }
        }
      }
      const effect = await runtime.loadEffect(plain)
      const warnings = () => effect.diagnostics.filter(d => d.code === 'lighting-query-required')
      await effect.replace(lit)
      expect(warnings()).toHaveLength(1)
      await effect.replace(plain)
      expect(warnings()).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })

  it('reuses packed billboards without creating scene geometry', async () => {
    const source = {
      path: 'billboard.json',
      source: {
        particle_effect: {
          description: { identifier: 'preview:test' },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 2 },
            'minecraft:emitter_lifetime_once': { active_time: 2 },
            'minecraft:particle_lifetime_expression': { max_lifetime: 2 },
            'minecraft:particle_appearance_billboard': {
              size: [1, 2],
              facing_camera_mode: 'rotate_xyz'
            }
          }
        }
      }
    }
    const direct = new ParticleRuntime({ maxParticles: 32 })
    try {
      const a = await direct.loadEffect(source)
      expect(a).not.toHaveProperty('renderNode')
      const batch = a.billboardBatch!
      expect(batch.count).toBe(2)
      expect(batch.data.byteLength).toBe(2 * 68)
      const bounds = new Box3()
      expandBillboardBounds(bounds, batch.data, batch.count)
      expect(bounds.isEmpty()).toBe(false)
      direct.advance(1 / 60)
      expect(a.billboardBatch!.data).toBe(batch.data)
      a.stop(true)
      expect(batch.count).toBe(0)
    } finally {
      direct.dispose()
    }
  })

  it('says whether particles moved, so that a fast screen can keep its picture', async () => {
    const runtime = new ParticleRuntime()
    try {
      await runtime.loadEffect(document('steps.json'))
      const moved = [1, 2, 3, 4].map(() => runtime.advance(1 / 120))
      expect(moved).toEqual([false, true, false, true])
      expect(runtime.advance(0)).toBe(false)
    } finally {
      runtime.dispose()
    }
  })

  it('grows a manual stream without replacing its texture', async () => {
    const runtime = new ParticleRuntime({ maxParticles: 1000 })
    try {
      const effect = await runtime.loadEffect({
        path: 'manual.json',
        source: {
          particle_effect: {
            description: { identifier: 'preview:manual' },
            components: {
              'minecraft:emitter_rate_manual': { max_particles: 1000 },
              'minecraft:emitter_lifetime_once': { active_time: 2 },
              'minecraft:particle_lifetime_expression': { max_lifetime: 2 }
            }
          }
        }
      })
      const batch = effect.billboardBatch!
      const texture = batch.texture
      const old = batch.data
      effect.emit(97)
      expect(batch.count).toBe(97)
      expect(batch.data).not.toBe(old)
      expect(batch.data.byteLength).toBe(128 * 68)
      expect(batch.texture).toBe(texture)
      expect(batch.data[96 * 17 + 6]).toBe(1)
    } finally {
      runtime.dispose()
    }
  })

  it('starts a loaded effect once with explicit autoStart', async () => {
    const onSoundEvent = vi.fn()
    const runtime = new ParticleRuntime({ onSoundEvent })
    try {
      await runtime.loadEffect(
        {
          source: {
            particle_effect: {
              components: { 'minecraft:emitter_lifetime_events': { creation_event: 'click' } },
              events: { click: { sound_effect: { event_name: 'random.click' } } }
            }
          }
        },
        { autoStart: true }
      )
      expect(onSoundEvent).toHaveBeenCalledTimes(1)
    } finally {
      runtime.dispose()
    }
  })

  it('resolves a missing texture on the first file change without content', async () => {
    let present = false
    const runtime = new ParticleRuntime({
      assets: {
        resolveTexture: () =>
          present ? { imageData: { width: 1, height: 1, data: new Uint8Array(4) } } : null
      }
    })
    try {
      const instance = await runtime.loadEffect(document('smoke.json', [], 'textures/smoke'))
      expect(instance.textureStatus.state).toBe('fallback')
      present = true
      await runtime.textureUpdated({ path: 'textures/smoke.png', kind: 'texture', revision: 1 })
      expect(instance.textureStatus.state).toBe('ready')
    } finally {
      runtime.dispose()
    }
  })

  it('does not cache an old texture miss that settles during a reload', async () => {
    let finish!: (value: null) => void
    const pending = new Promise<null>(resolve => {
      finish = resolve
    })
    const pixels = { imageData: { width: 1, height: 1, data: new Uint8Array(4) } }
    let first = true
    const runtime = new ParticleRuntime({
      assets: {
        resolveTexture: () => {
          if (first) {
            first = false
            return pending
          }
          finish(null)
          return pixels
        }
      }
    })
    try {
      const source = document('smoke.json', [], 'textures/smoke')
      const instance = runtime.attachEffect({}, source)
      await runtime.textureUpdated({ path: 'textures/smoke.png', kind: 'texture', revision: 1 })
      expect(instance.textureStatus.state).toBe('ready')
      expect((await runtime.loadEffect(source)).textureStatus.state).toBe('ready')
    } finally {
      finish(null)
      runtime.dispose()
    }
  })

  it.each(['active', 'removed', 'cleared', 'disposed', 'dependency'])(
    'does not re-prime an edited child after an older lookup resolves (%s)',
    async mode => {
      let finish!: (value: ReturnType<typeof document>) => void
      const pending = new Promise<ReturnType<typeof document>>(resolve => {
        finish = resolve
      })
      const resolveParticle = vi.fn((path: string) =>
        path === 'demo:child'
          ? pending
          : path === 'dep.json'
            ? {
                path,
                source: {
                  particle_effect: {
                    events: { spawn: { particle_effect: { effect: 'demo:grandchild' } } }
                  }
                }
              }
            : document('grandchild.json', [], 'disk')
      )
      const runtime = new ParticleRuntime({ assets: { resolveParticle } })
      try {
        const root = await runtime.loadEffect({
          path: 'parent.json',
          source: {
            particle_effect: {
              components: { 'minecraft:emitter_lifetime_events': { creation_event: 'spawn' } },
              events: { spawn: { particle_effect: { effect: 'demo:child' } } }
            }
          }
        })
        await runtime.particleUpdated({
          path: 'child.json',
          kind: 'particle',
          revision: 1,
          content:
            mode === 'dependency'
              ? document('child.json', ['dep.json'])
              : {
                  path: 'child.json',
                  source: {
                    particle_effect: {
                      events: { spawn: { particle_effect: { effect: 'demo:grandchild' } } }
                    }
                  }
                }
        })
        await runtime.particleUpdated({
          path: 'grandchild.json',
          kind: 'particle',
          revision: 1,
          content: document('grandchild.json', [], 'edited')
        })
        if (mode === 'removed') runtime.removeEffect(root)
        if (mode === 'cleared') runtime.clearEffects()
        if (mode === 'disposed') runtime.dispose()
        finish(document('child.json'))
        await new Promise(resolve => setTimeout(resolve, 0))
        if (mode !== 'disposed')
          expect(runtime.attachEffect({ path: 'grandchild.json' }).definition.texture).toBe(
            'edited'
          )
        expect(resolveParticle).toHaveBeenCalledTimes(mode === 'dependency' ? 3 : 2)
      } finally {
        runtime.dispose()
      }
    }
  )

  it('primes events of a new alias loaded after an edit while an older load is pending', async () => {
    let finish!: (value: ReturnType<typeof document>) => void
    const pending = new Promise<ReturnType<typeof document>>(resolve => {
      finish = resolve
    })
    const source = {
      particle_effect: {
        components: { 'minecraft:emitter_lifetime_events': { creation_event: 'spawn' } },
        events: { spawn: { particle_effect: { effect: 'demo:child' } } }
      }
    }
    const runtime = new ParticleRuntime({
      fixedStep: 0.25,
      assets: {
        resolveParticle: (path, from) => {
          if (path === 'demo:child')
            return from === 'first'
              ? pending
              : {
                  path: 'child.json',
                  source: {
                    particle_effect: {
                      components: {
                        'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'spawn' } }
                      },
                      events: { spawn: { particle_effect: { effect: 'grandchild.json' } } }
                    }
                  }
                }
          return document(path)
        }
      }
    })
    try {
      await runtime.loadEffect({ path: 'first', source })
      await runtime.particleUpdated({
        path: 'child.json',
        kind: 'particle',
        revision: 1,
        content: document('child.json')
      })
      await runtime.loadEffect({
        path: 'second',
        source: { particle_effect: { events: source.particle_effect.events } }
      })
      finish(document('child.json'))
      await new Promise(resolve => setTimeout(resolve, 0))
      runtime.advance(0.5)
      expect(
        [...runtime.effects].find(effect => effect.path === 'grandchild.json')?.elapsedTimeSeconds
      ).toBeGreaterThanOrEqual(0.25)
    } finally {
      runtime.dispose()
    }
  })

  it('does not re-prime an edited dependency from a pending root lookup', async () => {
    let finish!: (value: ReturnType<typeof document>) => void
    const pending = new Promise<ReturnType<typeof document>>(resolve => {
      finish = resolve
    })
    const runtime = new ParticleRuntime({
      assets: {
        resolveParticle: path =>
          path === 'dep.json' ? pending : document('nested.json', [], 'disk')
      }
    })
    try {
      const loading = runtime.loadEffect(document('root.json', ['dep.json']))
      await runtime.particleUpdated({
        path: 'dep.json',
        kind: 'particle',
        revision: 1,
        content: {
          path: 'dep.json',
          source: {
            particle_effect: {
              events: { spawn: { particle_effect: { effect: 'demo:nested' } } }
            }
          }
        }
      })
      await runtime.particleUpdated({
        path: 'nested.json',
        kind: 'particle',
        revision: 1,
        content: document('nested.json', [], 'edited')
      })
      finish(document('dep.json'))
      await loading
      expect(runtime.attachEffect({ path: 'nested.json' }).definition.texture).toBe('edited')
    } finally {
      runtime.dispose()
    }
  })

  it('prepares dependencies of a pending alias even if its first parent is removed', async () => {
    let finish!: (value: ReturnType<typeof document>) => void
    const pending = new Promise<ReturnType<typeof document>>(resolve => {
      finish = resolve
    })
    const runtime = new ParticleRuntime({
      assets: {
        resolveParticle: path =>
          path === 'demo:child' ? pending : document(path, path === 'mid.json' ? ['leaf.json'] : [])
      }
    })
    try {
      const first = await runtime.loadEffect({
        path: 'first',
        source: {
          particle_effect: {
            components: { 'minecraft:emitter_lifetime_events': { creation_event: 'spawn' } },
            events: { spawn: { particle_effect: { effect: 'demo:child' } } }
          }
        }
      })
      runtime.removeEffect(first)
      finish(document('child.json', ['mid.json']))
      await new Promise(resolve => setTimeout(resolve, 0))
      runtime.attachEffect({ path: 'child.json' })
      const update = await runtime.particleUpdated({
        path: 'leaf.json',
        kind: 'particle',
        revision: 1,
        content: document('leaf.json')
      })
      expect(update.affectedPaths).toContain('child.json')
    } finally {
      runtime.dispose()
    }
  })

  it.each(['event', 'root'])(
    'recomputes dependencies added after editing the %s source',
    async mode => {
      let finish!: (value: ReturnType<typeof document>) => void
      const pending = new Promise<ReturnType<typeof document>>(resolve => {
        finish = resolve
      })
      const runtime = new ParticleRuntime({
        assets: { resolveParticle: path => (path === 'demo:child' ? pending : document(path)) }
      })
      try {
        if (mode === 'event')
          await runtime.loadEffect({
            path: 'parent.json',
            source: {
              particle_effect: {
                components: { 'minecraft:emitter_lifetime_events': { creation_event: 'spawn' } },
                events: { spawn: { particle_effect: { effect: 'demo:child' } } }
              }
            }
          })
        await runtime.particleUpdated({
          path: 'child.json',
          kind: 'particle',
          revision: 1,
          content: document('child.json', ['mid.json'])
        })
        await runtime.particleUpdated({
          path: 'mid.json',
          kind: 'particle',
          revision: 1,
          content: document('mid.json', ['leaf.json'])
        })
        if (mode === 'root') await runtime.loadEffect(document('parent.json', ['child.json']))
        finish(document('child.json', ['mid.json']))
        await new Promise(resolve => setTimeout(resolve, 0))
        const update = await runtime.particleUpdated({
          path: 'leaf.json',
          kind: 'particle',
          revision: 1,
          content: document('leaf.json')
        })
        expect(update.affectedPaths).toContain(mode === 'root' ? 'parent.json' : 'child.json')
      } finally {
        runtime.dispose()
      }
    }
  )

  it('keeps an explicit refresh when effects are cleared during loading', async () => {
    let finish!: (value: ReturnType<typeof document>) => void
    const pending = new Promise<ReturnType<typeof document>>(resolve => {
      finish = resolve
    })
    let loading!: () => void
    const started = new Promise<void>(resolve => {
      loading = resolve
    })
    const runtime = new ParticleRuntime({
      assets: {
        resolveParticle: () => {
          loading()
          return pending
        }
      }
    })
    try {
      const current = document('smoke.json')
      await runtime.loadEffect(current)
      const update = runtime.particleUpdated({ path: current.path, kind: 'particle', revision: 1 })
      await started
      runtime.clearEffects()
      const replacement = document(current.path)
      replacement.source.particle_effect.description.identifier = 'updated'
      finish(replacement)
      await update
      expect(runtime.attachEffect({ path: current.path }).definition.identifier).toBe('updated')
    } finally {
      runtime.dispose()
    }
  })

  it.each(['child.json', 'other.json'])(
    'uses a primed child immediately after editing %s',
    async path => {
      let finish!: (value: ReturnType<typeof document>) => void
      const pending = new Promise<ReturnType<typeof document>>(resolve => {
        finish = resolve
      })
      const runtime = new ParticleRuntime({ assets: { resolveParticle: () => pending } })
      try {
        const parent = await runtime.loadEffect({
          path: 'parent.json',
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'spawn' } }
              },
              events: { spawn: { particle_effect: { effect: 'child.json' } } }
            }
          }
        })
        const current = document(path)
        current.source.particle_effect.description.identifier = 'updated'
        await runtime.particleUpdated({
          path: current.path,
          kind: 'particle',
          revision: 1,
          content: current
        })
        finish(document('child.json'))
        await pending
        parent.advance(0.25)
        expect(
          [...runtime.effects].find(effect => effect.path === 'child.json')?.definition.identifier
        ).toBe(path === 'child.json' ? 'updated' : 'child.json')
      } finally {
        runtime.dispose()
      }
    }
  )

  it.each(['child.json', 'other.json'])(
    'resolves a namespace lookup against the edit to %s',
    async path => {
      let finish!: (value: ReturnType<typeof document>) => void
      const pending = new Promise<ReturnType<typeof document>>(resolve => {
        finish = resolve
      })
      const runtime = new ParticleRuntime({ assets: { resolveParticle: () => pending } })
      try {
        runtime.removeEffect(await runtime.loadEffect(document('child.json', [], 'old')))
        await runtime.loadEffect({
          path: 'parent.json',
          source: {
            particle_effect: {
              components: { 'minecraft:emitter_lifetime_events': { creation_event: 'spawn' } },
              events: { spawn: { particle_effect: { effect: 'demo:child' } } }
            }
          }
        })
        await runtime.particleUpdated({
          path,
          kind: 'particle',
          revision: 1,
          content: document(path, [], 'edited')
        })
        finish(document('child.json', [], 'resolved'))
        await new Promise<void>(resolve => setTimeout(resolve, 0))
        expect(
          [...runtime.effects].find(effect => effect.path === 'child.json')?.definition.texture
        ).toBe(path === 'child.json' ? 'edited' : 'resolved')
      } finally {
        runtime.dispose()
      }
    }
  )

  it.each(['seek', 'reset'])(
    'keeps a valid primed child across %s and an unrelated edit',
    async action => {
      let finish!: (value: ReturnType<typeof document>) => void
      const pending = new Promise<ReturnType<typeof document>>(resolve => {
        finish = resolve
      })
      const resolveParticle = vi.fn(() => pending)
      const runtime = new ParticleRuntime({ fixedStep: 1 / 16, assets: { resolveParticle } })
      try {
        await runtime.loadEffect({
          path: 'parent.json',
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'spawn' } }
              },
              events: { spawn: { particle_effect: { effect: 'child.json' } } }
            }
          }
        })
        if (action === 'seek') await runtime.seek(0)
        else await runtime.reset()
        await runtime.particleUpdated({
          path: 'other.json',
          kind: 'particle',
          revision: 1,
          content: document('other.json')
        })
        finish(document('child.json'))
        await pending
        runtime.advance(0.5)
        expect(resolveParticle).toHaveBeenCalledTimes(1)
        expect(
          [...runtime.effects].find(effect => effect.path === 'child.json')!.elapsedTimeSeconds
        ).toBeGreaterThanOrEqual(0.25)
      } finally {
        runtime.dispose()
      }
    }
  )

  it.each(['repeated path', 'second edit', 'alias during refresh'])(
    'keeps the latest child source (%s)',
    async mode => {
      const loads: ((value: ReturnType<typeof document>) => void)[] = []
      const runtime = new ParticleRuntime({
        assets: {
          resolveParticle: path =>
            path === 'leaf.json'
              ? document(path)
              : new Promise<ReturnType<typeof document>>(resolve => loads.push(resolve))
        }
      })
      const repeated = mode !== 'alias during refresh'
      const effect = repeated ? 'child.json' : 'demo:child'
      const parent = {
        path: 'parent.json',
        source: {
          particle_effect: {
            components: { 'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'spawn' } } },
            events: { spawn: { particle_effect: { effect } } }
          }
        }
      }
      try {
        const dependencies = repeated ? [] : ['leaf.json']
        await runtime.loadEffect(
          repeated ? parent : document('child.json', dependencies, 'original')
        )
        const path = repeated ? 'other.json' : 'leaf.json'
        const update = runtime.particleUpdated({
          path,
          kind: 'particle',
          revision: 1,
          content: document(path)
        })
        await new Promise<void>(resolve => setTimeout(resolve, 0))
        const instance = await runtime.loadEffect(parent)
        const fresh = document('child.json', dependencies, 'fresh')
        const old = document('child.json', dependencies, 'old')
        loads[1]!(repeated ? fresh : old)
        await new Promise<void>(resolve => setTimeout(resolve, 0))
        if (mode === 'second edit')
          await runtime.particleUpdated({
            path,
            kind: 'particle',
            revision: 2,
            content: document(path)
          })
        loads[0]!(repeated ? old : fresh)
        await update
        instance.advance(0.25)
        await new Promise<void>(resolve => setTimeout(resolve, 0))
        expect([...runtime.effects].at(-1)?.definition.texture).toBe('fresh')
        expect(runtime.attachEffect({ path: 'child.json' }).definition.texture).toBe('fresh')
      } finally {
        runtime.dispose()
      }
    }
  )

  it.each(['old', 'missing'])(
    'follows the newest alias across two completed reads while the first is %s',
    async mode => {
      const loads: ((doc: ReturnType<typeof document> | null) => void)[] = []
      const runtime = new ParticleRuntime({
        assets: {
          resolveParticle: () =>
            new Promise<ReturnType<typeof document> | null>(resolve => loads.push(resolve))
        }
      })
      const parent = {
        path: 'parent.json',
        source: {
          particle_effect: {
            components: { 'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'spawn' } } },
            events: { spawn: { particle_effect: { effect: 'demo:child' } } }
          }
        }
      }
      try {
        const first = await runtime.loadEffect(parent)
        first.advance(0.25)
        for (const revision of [1, 2]) {
          await runtime.particleUpdated({
            kind: 'particle',
            path: 'other.json',
            revision,
            content: document('other.json')
          })
          await runtime.loadEffect(parent)
          loads[revision]!(document('child.json', [], revision === 1 ? 'middle' : 'latest'))
          await new Promise<void>(resolve => setTimeout(resolve, 0))
        }
        loads[0]!(mode === 'old' ? document('child.json', [], 'old') : null)
        await new Promise<void>(resolve => setTimeout(resolve, 0))
        expect([...runtime.effects].at(-1)?.definition.texture).toBe('latest')
        expect(runtime.attachEffect({ path: 'child.json' }).definition.texture).toBe('latest')
      } finally {
        runtime.dispose()
      }
    }
  )

  it('keeps pathless aliases separate during a pathless root refresh', async () => {
    let finish!: (value: { source: ReturnType<typeof document>['source'] }) => void
    const reload = new Promise<{ source: ReturnType<typeof document>['source'] }>(resolve => {
      finish = resolve
    })
    const runtime = new ParticleRuntime({
      assets: {
        resolveParticle: ref => {
          if (ref === 'root.json') return reload
          if (ref === 'demo:spark') return { source: document('spark', [], 'spark').source }
          return document(ref)
        }
      }
    })
    try {
      await runtime.loadEffect(document('root.json', ['leaf.json']))
      const update = runtime.particleUpdated({
        path: 'leaf.json',
        kind: 'particle',
        revision: 1,
        content: document('leaf.json')
      })
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      const instance = await runtime.loadEffect({
        path: 'parent.json',
        source: {
          particle_effect: {
            components: { 'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'spawn' } } },
            events: { spawn: { particle_effect: { effect: 'demo:spark' } } }
          }
        }
      })
      finish({ source: document('root.json', [], 'reloaded root').source })
      await update
      instance.advance(0.25)
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      expect([...runtime.effects].at(-1)?.definition.texture).toBe('spark')
    } finally {
      runtime.dispose()
    }
  })

  it('keeps the latest lookup across clearing and an unrelated source update', async () => {
    const loads: ((value: ReturnType<typeof document>) => void)[] = []
    const runtime = new ParticleRuntime({
      assets: {
        resolveParticle: () =>
          new Promise<ReturnType<typeof document>>(resolve => loads.push(resolve))
      }
    })
    const source = {
      path: 'parent.json',
      source: {
        particle_effect: {
          components: { 'minecraft:emitter_lifetime_events': { creation_event: 'spawn' } },
          events: { spawn: { particle_effect: { effect: 'demo:child' } } }
        }
      }
    }
    try {
      const fresh = document('child.json', [], 'fresh')
      runtime.removeEffect(await runtime.loadEffect(fresh))
      await runtime.loadEffect(source)
      runtime.clearEffects()
      await runtime.loadEffect(source)
      await runtime.particleUpdated({
        path: 'other.json',
        kind: 'particle',
        revision: 1,
        content: document('other.json')
      })
      loads[1]!(fresh)
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      loads[0]!(document('child.json', [], 'stale'))
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      expect(
        [...runtime.effects].find(effect => effect.path === 'child.json')?.definition.texture
      ).toBe('fresh')
      expect(runtime.attachEffect({ path: 'child.json' }).definition.texture).toBe('fresh')
    } finally {
      runtime.dispose()
    }
  })

  it('keeps a child edit made while its dependencies were loading', async () => {
    let finish!: (value: ReturnType<typeof document>) => void
    const pending = new Promise<ReturnType<typeof document>>(resolve => {
      finish = resolve
    })
    let loading!: () => void
    const started = new Promise<void>(resolve => {
      loading = resolve
    })
    const runtime = new ParticleRuntime({
      assets: {
        resolveParticle: path => {
          if (path === 'demo:child') return document('child.json', ['dep.json'], 'stale')
          loading()
          return pending
        }
      }
    })
    try {
      await runtime.loadEffect({
        path: 'parent.json',
        source: {
          particle_effect: {
            components: { 'minecraft:emitter_lifetime_events': { creation_event: 'spawn' } },
            events: { spawn: { particle_effect: { effect: 'demo:child' } } }
          }
        }
      })
      await started
      await runtime.particleUpdated({
        path: 'child.json',
        kind: 'particle',
        revision: 1,
        content: document('child.json', [], 'edited')
      })
      finish(document('dep.json'))
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      expect(
        [...runtime.effects].find(effect => effect.path === 'child.json')?.definition.texture
      ).toBe('edited')
      expect(runtime.attachEffect({ path: 'child.json' }).definition.texture).toBe('edited')
    } finally {
      runtime.dispose()
    }
  })

  it.each(['active', 'reattach', 'repeat', 'nested alias', 'overlap'])(
    'tracks transitive dependencies when two parents prime the same alias (%s)',
    async mode => {
      const runtime = new ParticleRuntime({
        assets: {
          resolveParticle: path => {
            if (path === 'demo:child')
              return document('child.json', [mode === 'nested alias' ? 'demo:mid' : 'mid.json'])
            if (path === 'demo:mid') return document('mid.json', ['leaf.json'])
            if (path === 'mid.json') return document(path, ['leaf.json'])
            return document(path)
          }
        }
      })
      const source = {
        particle_effect: {
          components: {
            'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'spawn', '0.5': 'spawn' } }
          },
          events: { spawn: { particle_effect: { effect: 'demo:child' } } }
        }
      }
      try {
        const first = await runtime.loadEffect({ path: 'first.json', source })
        if (mode === 'repeat' || mode === 'nested alias') {
          first.advance(0.25)
          await new Promise<void>(resolve => setTimeout(resolve, 0))
        }
        if (mode === 'overlap') first.advance(0.25)
        await runtime.loadEffect({ path: 'second.json', source })
        if (mode !== 'overlap') first.advance(0.25)
        await new Promise<void>(resolve => setTimeout(resolve, 0))
        if (mode !== 'active') {
          runtime.removeEffect(first)
          runtime.attachEffect({ path: 'child.json' })
        }
        const update = await runtime.particleUpdated({
          path: 'leaf.json',
          kind: 'particle',
          revision: 1,
          content: document('leaf.json')
        })
        expect(update.affectedPaths).toContain('child.json')
      } finally {
        runtime.dispose()
      }
    }
  )

  it('tracks transitive dependencies on a primed alias inside a dependency graph', async () => {
    const runtime = new ParticleRuntime({
      assets: {
        resolveParticle: path => {
          if (path === 'demo:mid') return document('mid.json', ['next.json'])
          if (path === 'next.json') return document(path, ['leaf.json'])
          return document(path)
        }
      }
    })
    try {
      for (const path of ['first.json', 'other.json']) {
        const source = {
          particle_effect: { events: { spawn: { particle_effect: { effect: 'demo:mid' } } } }
        }
        runtime.removeEffect(await runtime.loadEffect({ path, source }))
      }
      runtime.removeEffect(await runtime.loadEffect(document('first.json', ['demo:mid'])))
      runtime.attachEffect({ path: 'mid.json' })
      const update = await runtime.particleUpdated({
        path: 'leaf.json',
        kind: 'particle',
        revision: 1,
        content: document('leaf.json')
      })
      expect(update.affectedPaths).toContain('mid.json')
    } finally {
      runtime.dispose()
    }
  })

  it('keeps an explicit refresh returning the same document over an older namespace lookup', async () => {
    let finish!: (value: ReturnType<typeof document>) => void
    const pending = new Promise<ReturnType<typeof document>>(resolve => {
      finish = resolve
    })
    const current = document('child.json', [], 'edited')
    const runtime = new ParticleRuntime({
      assets: { resolveParticle: path => (path === 'demo:child' ? pending : current) }
    })
    try {
      runtime.removeEffect(await runtime.loadEffect(current))
      await runtime.loadEffect({
        path: 'parent.json',
        source: {
          particle_effect: {
            events: { spawn: { particle_effect: { effect: 'demo:child' } } }
          }
        }
      })
      await runtime.particleUpdated({ path: current.path, kind: 'particle', revision: 1 })
      finish(document('child.json', [], 'stale'))
      await pending
      expect(runtime.attachEffect({ path: current.path }).definition.texture).toBe('edited')
    } finally {
      runtime.dispose()
    }
  })

  it('does not count attaching an older child as a new document read', async () => {
    let finish!: (value: ReturnType<typeof document>) => void
    const pending = new Promise<ReturnType<typeof document>>(resolve => {
      finish = resolve
    })
    let dependency!: (value: ReturnType<typeof document>) => void
    const dep = new Promise<ReturnType<typeof document>>(resolve => {
      dependency = resolve
    })
    const runtime = new ParticleRuntime({
      assets: {
        resolveParticle: (path, parent) => {
          if (path === 'dep.json') return dep
          if (parent === 'first') return document('child.json', ['dep.json'], 'old')
          if (parent === 'second') return document('child.json', [], 'other')
          return pending
        }
      }
    })
    const source = {
      particle_effect: {
        components: { 'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'spawn' } } },
        events: { spawn: { particle_effect: { effect: 'demo:child' } } }
      }
    }
    try {
      const first = await runtime.loadEffect({ path: 'first', source })
      first.advance(0.25)
      await runtime.loadEffect({ path: 'second', source })
      const third = await runtime.loadEffect({ path: 'third', source })
      third.advance(0.25)
      dependency(document('dep.json'))
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      finish(document('child.json', [], 'fresh'))
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      expect(
        [...runtime.effects]
          .filter(effect => effect.path === 'child.json')
          .map(effect => effect.definition.texture)
      ).toEqual(['old', 'fresh'])
    } finally {
      runtime.dispose()
    }
  })

  it('does not replace a pending alias with an earlier spawn of another parent', async () => {
    const fresh = document('child.json', [], 'fresh')
    let finish!: (value: typeof fresh) => void
    const pending = new Promise<typeof fresh>(resolve => {
      finish = resolve
    })
    const runtime = new ParticleRuntime({
      assets: {
        resolveParticle: (_, path) =>
          path === 'first' ? document('child.json', [], 'old') : path === 'second' ? pending : fresh
      }
    })
    const source = {
      particle_effect: {
        components: { 'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'spawn' } } },
        events: { spawn: { particle_effect: { effect: 'demo:child' } } }
      }
    }
    try {
      const first = await runtime.loadEffect({ path: 'first', source })
      const second = await runtime.loadEffect({ path: 'second', source })
      second.advance(0.25)
      await runtime.loadEffect({ path: 'third', source })
      first.advance(0.25)
      await new Promise(resolve => setTimeout(resolve, 0))
      runtime.removeEffect(first)
      finish(fresh)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(
        [...runtime.effects].find(effect => effect.path === 'child.json')?.definition.texture
      ).toBe('fresh')
      expect(runtime.attachEffect({ path: 'child.json' }).definition.texture).toBe('fresh')
    } finally {
      runtime.dispose()
    }
  })

  it('tracks an edited alias re-primed while a previous dependency is loading', async () => {
    let finish!: (value: ReturnType<typeof document>) => void
    const pending = new Promise<ReturnType<typeof document>>(resolve => {
      finish = resolve
    })
    const runtime = new ParticleRuntime({
      assets: {
        resolveParticle: (path, source) => {
          if (path === 'demo:child')
            return document(
              'child.json',
              source === 'first' ? ['mid.json', 'slow.json'] : ['mid.json']
            )
          if (path === 'mid.json') return document(path, ['leaf.json'])
          if (path === 'slow.json') return pending
          return document(path)
        }
      }
    })
    const source = {
      particle_effect: {
        components: { 'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'spawn' } } },
        events: { spawn: { particle_effect: { effect: 'demo:child' } } }
      }
    }
    try {
      const first = await runtime.loadEffect({ path: 'first', source })
      first.advance(0.25)
      await new Promise(resolve => setTimeout(resolve, 0))
      await runtime.particleUpdated({
        kind: 'particle',
        path: 'child.json',
        revision: 1,
        content: document('child.json', ['mid.json'])
      })
      await runtime.loadEffect({ path: 'second', source })
      finish(document('slow.json'))
      await new Promise(resolve => setTimeout(resolve, 0))
      const update = await runtime.particleUpdated({
        kind: 'particle',
        path: 'leaf.json',
        revision: 1,
        content: document('leaf.json')
      })
      expect(update.affectedPaths).toContain('child.json')
    } finally {
      runtime.dispose()
    }
  })

  it('loads and seeks deeply nested event sequences without recursing', async () => {
    const resolveParticle = vi.fn(() => null)
    const runtime = new ParticleRuntime({ assets: { resolveParticle } })
    try {
      let event: unknown = { particle_effect: { effect: 'child' } }
      for (let i = 0; i < 10_000; i++) event = { sequence: [event] }
      const parent = await runtime.loadEffect({
        source: { particle_effect: { events: { deep: event } } }
      })
      expect(resolveParticle).toHaveBeenCalledWith('child', undefined)
      await runtime.seek(0.1)
      parent.triggerEvents(['deep'])
      expect(parent.diagnostics.some(problem => problem.code === 'particle-event-limit')).toBe(true)
    } finally {
      runtime.dispose()
    }
  })

  it.each(['creation', 'timeline'])(
    'bounds self-spawning %s events and releases their capacity',
    async mode => {
      let calls = 0
      const runtime = new ParticleRuntime({
        maxParticles: 1,
        fixedStep: 0.125,
        onEffectEvent: event => {
          if (++calls > 257) event.effect = 'end'
        }
      })
      try {
        const root = await runtime.loadEffect({
          path: 'self',
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_lifetime_once': { active_time: 100 },
                'minecraft:emitter_lifetime_events':
                  mode === 'creation'
                    ? { creation_event: 'spawn' }
                    : { timeline: { '0.125': 'spawn' } }
              },
              events: { spawn: { particle_effect: { effect: 'self' } } }
            }
          }
        })
        if (mode === 'timeline') {
          for (let i = 0; i < 257; i++) runtime.advance(0.125)
        }
        expect(runtime.effects.size).toBe(257)
        calls = 0
        root.triggerEvents(['spawn'])
        expect(runtime.effects.size).toBe(257)
        expect(runtime.diagnostics.filter(d => d.code === 'particle-child-limit')).toHaveLength(1)
        const other = await runtime.loadEffect({
          path: 'other',
          source: {
            particle_effect: {
              events: { spawn: { particle_effect: { effect: 'other' } } }
            }
          }
        })
        other.triggerEvents(['spawn'])
        expect(runtime.effects.size).toBe(259)
        runtime.removeEffect([...runtime.effects][1]!)
        expect(runtime.effects.size).toBe(3)
        calls = 0
        root.triggerEvents(['spawn'])
        expect(runtime.effects.size).toBe(mode === 'creation' ? 259 : 4)
        expect(runtime.effects.has(other)).toBe(true)
      } finally {
        runtime.dispose()
      }
    }
  )

  it.each(['burst', 'spaced', 'resume', 'nested', 'edit', 'simultaneous', 'clock'])(
    'seeks past expired children without exhausting the live budget (%s)',
    async mode => {
      const runtime = new ParticleRuntime({ fixedStep: 0.125, maxParticles: 1 })
      try {
        runtime.removeEffect(
          runtime.attachEffect(
            { autoStart: false },
            {
              path: 'short',
              source: {
                particle_effect: {
                  components: {
                    'minecraft:emitter_lifetime_once': { active_time: 0.25 }
                  }
                }
              }
            }
          )
        )
        runtime.removeEffect(
          runtime.attachEffect(
            { autoStart: false },
            {
              path: 'long',
              source: {
                particle_effect: {
                  components: {
                    'minecraft:emitter_lifetime_once': { active_time: 2 },
                    'minecraft:emitter_lifetime_events': { timeline: { '0.75': 'spawn' } }
                  },
                  events: { spawn: { particle_effect: { effect: 'short' } } }
                }
              }
            }
          )
        )
        const clock = { id: Symbol() }
        const timeline =
          mode === 'spaced'
            ? Object.fromEntries(Array.from({ length: 257 }, (_, i) => [(i + 1) * 0.125, 'spawn']))
            : mode === 'nested'
              ? { '0.125': 'long', '0.25': Array(255).fill('spawn'), 1: 'spawn' }
              : {
                  '0.125': Array(256).fill('spawn'),
                  [mode === 'simultaneous' || mode === 'clock' ? 0.375 : 1]: 'spawn'
                }
        const source = {
          path: 'parent',
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_lifetime_once': { active_time: 60 },
                'minecraft:emitter_lifetime_events': { timeline }
              },
              events: {
                long: { particle_effect: { effect: 'long' } },
                spawn: { particle_effect: { effect: 'short' } }
              }
            }
          }
        }
        const root = await runtime.loadEffect(
          source,
          mode === 'clock' ? { clock, clockStart: 0 } : {}
        )
        if (mode === 'resume') {
          await runtime.seek(0.875)
          runtime.advance(0.125)
        } else if (mode === 'edit') {
          runtime.advance(1)
          await runtime.particleUpdated({
            path: source.path,
            kind: 'particle',
            revision: 1,
            content: source
          })
        } else if (mode === 'simultaneous') runtime.advance(0.375)
        else if (mode === 'clock') runtime.advanceTo(clock, 0.375)
        else await runtime.seek(mode === 'spaced' ? 257 * 0.125 : 1)
        expect(
          [...runtime.effects].filter(effect => effect !== root && !effect.finished)
        ).toHaveLength(mode === 'nested' ? 3 : mode === 'spaced' ? 2 : 1)
        expect(runtime.diagnostics.some(d => d.code === 'particle-child-limit')).toBe(false)
      } finally {
        runtime.dispose()
      }
    }
  )

  it.each([
    ['before', 'seek'],
    ['during', 'seek'],
    ['before', 'edit'],
    ['during', 'edit'],
    ['before', 'alias edit'],
    ['during', 'alias edit'],
    ['before', 'prepared alias edit']
  ])('checks nested births %s sibling occupancy at their event time (%s)', async (mode, action) => {
    const onSoundEvent = vi.fn()
    const aliases = new Map<string, ParticleDocument>()
    const prefix = action.includes('alias') ? 'demo:' : ''
    const prepared = action === 'prepared alias edit'
    if (prepared) aliases.set('leaf', document('leaf'))
    const runtime = new ParticleRuntime({
      maxParticles: 1,
      fixedStep: 0.125,
      onSoundEvent,
      assets: { resolveParticle: key => aliases.get(key) ?? null }
    })
    try {
      const events = {
        spawn: { particle_effect: { effect: prefix + 'nested' } },
        long: { particle_effect: { effect: prefix + 'long' } },
        sibling: { particle_effect: { effect: prefix + 'sibling' } },
        click: { sound_effect: { event_name: 'random.click' } }
      }
      for (const path of ['long', 'sibling', 'nested']) {
        const active_time =
          path === 'long'
            ? 2
            : path === 'sibling'
              ? mode === 'before'
                ? 2
                : 0.5
              : mode === 'before'
                ? 0.25
                : 2
        const child = {
          path,
          dependencies: prepared && path === 'long' ? ['leaf'] : [],
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_lifetime_once': { active_time },
                'minecraft:emitter_lifetime_events':
                  path === 'long'
                    ? { timeline: { '0.125': 'spawn' } }
                    : path === 'nested'
                      ? { creation_event: 'click' }
                      : {}
              },
              events
            }
          }
        }
        if (prefix) aliases.set(prefix + path, child)
        else runtime.removeEffect(runtime.attachEffect({ autoStart: false }, child))
      }
      const siblings = Array(255).fill('sibling')
      const timeline =
        mode === 'before'
          ? { '0.125': 'long', '0.75': siblings }
          : { '0.125': [...siblings, 'long'] }
      const source = {
        path: 'root',
        dependencies: prepared ? ['demo:long', 'demo:nested', 'demo:sibling'] : [],
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_lifetime_once': { active_time: 2 },
              'minecraft:emitter_lifetime_events': { timeline }
            },
            events
          }
        }
      }
      if (action !== 'seek') {
        await runtime.loadEffect(document('root'))
        runtime.advance(1)
        await runtime.particleUpdated({
          path: 'root',
          kind: 'particle',
          revision: 1,
          content: source
        })
        await new Promise<void>(resolve => setTimeout(resolve, 0))
      } else {
        await runtime.loadEffect(source)
        await runtime.seek(1)
      }
      expect(onSoundEvent).toHaveBeenCalledTimes(mode === 'before' ? 1 : 0)
      if (prefix) {
        const active = () =>
          [...runtime.effects]
            .filter(effect => !effect.finished)
            .map(effect => [effect.path, effect.elapsedTimeSeconds])
        const edited = active()
        await runtime.seek(1)
        expect(active()).toEqual(edited)
      }
      expect(runtime.diagnostics.some(d => d.code === 'particle-child-limit')).toBe(
        mode === 'during'
      )
    } finally {
      runtime.dispose()
    }
  })

  it.each(['live', 'seek', 'edit'])('preserves full steady steps at capacity (%s)', async mode => {
    const runtime = new ParticleRuntime({ maxParticles: 8 })
    try {
      const events = {
        fire: { particle_effect: { effect: 'steady' } },
        sibling: { particle_effect: { effect: 'sibling' } }
      }
      for (const path of ['steady', 'sibling']) {
        const child = {
          path,
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_lifetime_once': { active_time: path === 'steady' ? 2 : 0.06 },
                'minecraft:emitter_rate_steady': {
                  spawn_rate: path === 'steady' ? 60 : 0,
                  max_particles: 8
                },
                'minecraft:particle_lifetime_expression': { max_lifetime: 3 }
              }
            }
          }
        }
        runtime.removeEffect(runtime.attachEffect({ autoStart: false }, child))
      }
      const source = {
        path: 'root',
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_lifetime_once': { active_time: 2 },
              'minecraft:emitter_lifetime_events': {
                creation_event: ['fire', ...Array(255).fill('sibling')],
                timeline: { '0.06': 'sibling' }
              }
            },
            events
          }
        }
      }
      await runtime.loadEffect(mode === 'edit' ? document('root') : source)
      if (mode === 'seek') await runtime.seek(4 / 60)
      else runtime.advance(4 / 60)
      if (mode === 'edit')
        await runtime.particleUpdated({
          path: 'root',
          kind: 'particle',
          revision: 1,
          content: source
        })
      expect([...runtime.effects].find(effect => effect.path === 'steady')!.particles.length).toBe(
        4
      )
    } finally {
      runtime.dispose()
    }
  })

  it('matches steady emission at the default step during child replay', async () => {
    const runtime = new ParticleRuntime()
    try {
      runtime.removeEffect(runtime.attachEffect({ autoStart: false }, document('child')))
      const root = await runtime.loadEffect({
        path: 'root',
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_lifetime_once': { active_time: 3 },
              'minecraft:emitter_lifetime_events': { timeline: { '0.05': 'spawn' } },
              'minecraft:emitter_rate_steady': { spawn_rate: 60, max_particles: 100 },
              'minecraft:particle_lifetime_expression': { max_lifetime: 3 }
            },
            events: { spawn: { particle_effect: { effect: 'child' } } }
          }
        }
      })
      runtime.advance(4 / 60)
      expect(root.particles.length).toBe(4)
      await runtime.seek(4 / 60)
      expect(root.particles.length).toBe(4)
    } finally {
      runtime.dispose()
    }
  })

  it.each(['pause', 'advance'])(
    'honors %s while a child texture loads during seek',
    async action => {
      let finish!: (value: null) => void
      const pending = new Promise<null>(resolve => {
        finish = resolve
      })
      const runtime = new ParticleRuntime({
        fixedStep: 0.125,
        assets: { resolveTexture: path => (path === 'atlas' ? pending : null) }
      })
      try {
        runtime.removeEffect(
          runtime.attachEffect({ autoStart: false }, document('child', [], 'atlas'))
        )
        const root = await runtime.loadEffect({
          path: 'root',
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_lifetime_once': { active_time: 3 },
                'minecraft:emitter_lifetime_events': { timeline: { '0.125': 'spawn' } }
              },
              events: { spawn: { particle_effect: { effect: 'child' } } }
            }
          }
        })
        const seek = runtime.seek(1)
        await new Promise<void>(resolve => setTimeout(resolve, 0))
        if (action === 'pause') runtime.pause()
        else runtime.advance(0.125)
        finish(null)
        await seek
        expect(root.active).toBe(action === 'advance')
        expect(root.elapsedTimeSeconds).toBe(action === 'advance' ? 1.125 : 1)
      } finally {
        finish(null)
        runtime.dispose()
      }
    }
  )

  it('keeps elapsed time when a retained root finishes before a child during seek', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.125 })
    try {
      runtime.removeEffect(runtime.attachEffect({ autoStart: false }, document('child')))
      const source = {
        path: 'root',
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_lifetime_once': { active_time: 0.25 },
              'minecraft:emitter_lifetime_events': { timeline: { '0.125': 'spawn' } }
            },
            events: { spawn: { particle_effect: { effect: 'child' } } }
          }
        }
      }
      const root = await runtime.loadEffect(source, { retainOnCompletion: true })
      await runtime.seek(1)
      expect(root.elapsedTimeSeconds).toBe(1)
      await runtime.particleUpdated({
        path: 'root',
        kind: 'particle',
        revision: 1,
        content: source
      })
      expect([...runtime.effects].at(-1)?.elapsedTimeSeconds).toBe(0.875)
    } finally {
      runtime.dispose()
    }
  })

  it('rejects nonfinite seeks before replaying children', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.125 })
    try {
      await runtime.loadEffect({
        source: { particle_effect: { events: { spawn: { particle_effect: { effect: 'child' } } } } }
      })
      let checks = 0
      await runtime.seek(Number.NaN, () => ++checks < 1000)
      expect(checks).toBeLessThan(1000)
    } finally {
      runtime.dispose()
    }
  })

  it('limits live children across repeated recursive random choices', async () => {
    const runtime = new ParticleRuntime({ maxParticles: 1 })
    try {
      runtime.removeEffect(runtime.attachEffect({ autoStart: false }, document('child')))
      const root = await runtime.loadEffect({
        source: {
          particle_effect: {
            events: {
              loop: {
                randomize: [
                  { weight: 1, sequence: [{ particle_effect: { effect: 'child' } }, 'loop'] }
                ]
              }
            }
          }
        }
      })
      root.triggerEvents(['loop', 'loop'])
      expect(runtime.effects.size).toBe(257)
      expect(runtime.diagnostics.filter(d => d.code === 'particle-child-limit')).toHaveLength(1)
    } finally {
      runtime.dispose()
    }
  })

  it('stops a cyclic event but still fires the next top-level event', async () => {
    const sounds: string[] = []
    const runtime = new ParticleRuntime({ onSoundEvent: event => sounds.push(event.name) })
    try {
      await runtime.loadEffect({
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_lifetime_events': { creation_event: ['a', 'start'] }
            },
            events: {
              start: { sequence: ['click', 'alias'] },
              alias: 'click',
              a: 'b',
              b: 'a',
              click: { sound_effect: { event_name: 'random.click' } }
            }
          }
        }
      })
      expect(sounds).toEqual(['start.0', 'start.1'])
    } finally {
      runtime.dispose()
    }
  })

  it('stops recursive spawns and reports the cycle only once per effect', async () => {
    const runtime = new ParticleRuntime()
    try {
      const events = {
        loop: { sequence: [{ particle_effect: { effect: 'child' } }, 'loop'] },
        other: ['other', 'other']
      }
      const instance = await runtime.loadEffect({ source: { particle_effect: { events } } })
      for (let frame = 0; frame < 3; frame++) {
        const queued = instance.triggerEvents(['loop', 'other'], undefined, true)
        expect(queued.map(entry => entry.effect)).toEqual(['child'])
      }
      expect(instance.diagnostics.filter(d => d.code === 'particle-event-limit')).toEqual([
        expect.objectContaining({ message: expect.stringContaining('loop') })
      ])
    } finally {
      runtime.dispose()
    }
  })

  it('bounds recursive random choices per top-level event', async () => {
    const runtime = new ParticleRuntime()
    try {
      const events = {
        loop: { randomize: [{ sequence: ['loop'] }] },
        next: { particle_effect: { effect: 'done' } }
      }
      const instance = await runtime.loadEffect({ source: { particle_effect: { events } } })
      const queued = instance.triggerEvents(['loop', 'next'], undefined, true)
      expect(queued.map(entry => entry.effect)).toEqual(['done'])
      expect(instance.diagnostics).toContainEqual(
        expect.objectContaining({
          code: 'particle-event-limit',
          message: expect.stringContaining('1024')
        })
      )
    } finally {
      runtime.dispose()
    }
  })

  it('does not count an unselected random branch against the visit limit', async () => {
    const runtime = new ParticleRuntime()
    try {
      const events = {
        many: {
          sequence: Array.from({ length: 1023 }, () => ({ randomize: [{ weight: 0 }] })),
          particle_effect: { effect: 'done' }
        }
      }
      const instance = await runtime.loadEffect({ source: { particle_effect: { events } } })
      const queued = instance.triggerEvents(['many'], undefined, true)
      expect(queued.map(entry => entry.effect)).toEqual(['done'])
    } finally {
      runtime.dispose()
    }
  })

  it('lets weighted recursion terminate and dispatches effects in order', async () => {
    const runtime = new ParticleRuntime()
    try {
      const events = {
        loop: {
          pre_effect_expression: 'v.count=v.count+1;',
          randomize: [
            { weight: 'v.count < 3', sequence: ['loop'] },
            { weight: 'v.count >= 3', particle_effect: { effect: 'done' } }
          ],
          particle_effect: { effect: 'loop' }
        }
      }
      const instance = await runtime.loadEffect({ source: { particle_effect: { events } } })
      const queued = instance.triggerEvents(['loop'], undefined, true)
      expect(queued.map(entry => entry.effect)).toEqual(['done', 'loop', 'loop', 'loop'])
    } finally {
      runtime.dispose()
    }
  })

  it('allows an independent trigger in a sound callback to reuse the same event', async () => {
    const sounds: string[] = []
    let trigger: () => void
    const runtime = new ParticleRuntime({
      onSoundEvent: event => {
        sounds.push(event.name)
        if (sounds.length === 1) trigger()
      }
    })
    try {
      const instance = await runtime.loadEffect({
        source: {
          particle_effect: { events: { click: { sound_effect: { event_name: 'random.click' } } } }
        }
      })
      trigger = () => instance.triggerEvents(['click'])
      trigger()
      expect(sounds).toEqual(['click', 'click'])
    } finally {
      runtime.dispose()
    }
  })

  it.each([0, -1, NaN, Infinity])(
    'uses the default step for fast-forward with %s',
    async fixedStep => {
      const runtime = new ParticleRuntime({ fixedStep })
      try {
        const instance = await runtime.loadEffect(document('advance.json'))
        // Check progress before entering the synchronous loop.
        expect(runtime.getFixedStep()).toBe(1 / 60)
        runtime.advanceEffectTo(instance, 0.1)
        expect(instance.timeSeconds).toBeCloseTo(0.1)
      } finally {
        runtime.dispose()
      }
    }
  )

  it.each(['stop', 'restart'])(
    'does not replay an in-flight seek after %s resets its emitter',
    async action => {
      const runtime = new ParticleRuntime({ fixedStep: 0.01, maxSubSteps: 100 })
      const instance = await runtime.loadEffect(document('cancel-seek.json'))
      // Seek backwards so the in-flight seek is a full replay through play().
      await runtime.seek(3)
      let finish!: () => void
      const gate = new Promise<void>(resolve => {
        finish = resolve
      })
      const play = instance.play.bind(instance)
      vi.spyOn(instance, 'play').mockImplementationOnce(async reload => {
        await play(reload)
        await gate
      })
      const seek = runtime.seek(2)
      await runtime.reset()
      if (action === 'stop') runtime.pause()
      finish()
      await seek
      expect(instance.timeSeconds).toBe(0)
      runtime.advance(0.1)
      expect(instance.timeSeconds).toBeCloseTo(action === 'stop' ? 0 : 0.1, 5)
      runtime.dispose()
    }
  )

  it('drops diagnostics of an earlier revision once the source is fixed', async () => {
    const source = (rotation: boolean) => ({
      particle_effect: {
        components: {
          'minecraft:emitter_rate_steady': { spawn_rate: 1, max_particles: 1 },
          'minecraft:emitter_local_space': { position: false, rotation }
        }
      }
    })
    const runtime = new ParticleRuntime()
    await runtime.loadEffect({ path: 'fix.json', source: source(false) })
    const codes = () => runtime.diagnostics.map(entry => entry.code)
    expect(codes()).not.toContain('invalid-local-space-combination')
    await runtime.particleUpdated({
      path: 'fix.json',
      kind: 'particle',
      revision: 1,
      content: source(true)
    })
    expect(codes()).toContain('invalid-local-space-combination')
    await runtime.particleUpdated({
      path: 'fix.json',
      kind: 'particle',
      revision: 2,
      content: source(false)
    })
    expect(codes()).not.toContain('invalid-local-space-combination')
    runtime.dispose()
  })

  it('steps forward from the live state instead of replaying from zero', async () => {
    const looping = {
      path: 'step.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_steady': { spawn_rate: 20, max_particles: 100 },
            'minecraft:emitter_lifetime_looping': { active_time: 1 },
            'minecraft:particle_lifetime_expression': { max_lifetime: 2 }
          }
        }
      }
    }
    const runtime = new ParticleRuntime({ fixedStep: 1 / 60, maxSubSteps: 200 })
    const instance = await runtime.loadEffect(looping)
    await runtime.seek(0.9)
    const play = vi.spyOn(instance, 'play')
    // Crossing the loop boundary keeps the particles of the previous loop.
    await runtime.seek(1.1)
    expect(play).not.toHaveBeenCalled()
    expect(instance.timeSeconds).toBeCloseTo(0.1, 5)
    expect(instance.particles.length).toBeGreaterThan(20)
    const ages = instance.particles.map(particle => particle.age)
    await runtime.seek(1.1)
    expect(instance.particles.map(particle => particle.age)).toEqual(ages)
    expect(play).not.toHaveBeenCalled()
    await runtime.seek(1.2)
    expect(instance.elapsedTimeSeconds).toBeCloseTo(1.2, 5)
    expect(instance.timeSeconds).toBeCloseTo(0.2, 5)
    expect(instance.particles[0]!.age).toBeCloseTo(ages[0]! + 0.1, 5)
    // A backward absolute target can still be ahead of the wrapped emitter age.
    await runtime.seek(0.9)
    expect(play).toHaveBeenCalledTimes(1)
    expect(instance.elapsedTimeSeconds).toBeCloseTo(0.9, 5)
    expect(instance.timeSeconds).toBeCloseTo(0.9, 5)
    // Seeking backwards again replays from the start.
    await runtime.seek(0.05)
    expect(play).toHaveBeenCalledTimes(2)
    expect(instance.timeSeconds).toBeCloseTo(0.05, 5)
    expect(instance.particles.length).toBeLessThanOrEqual(1)
    runtime.dispose()
  })

  it.each([false, true])(
    'publishes fast-forwarded particles with a registered camera: %s',
    async withCamera => {
      const runtime = new ParticleRuntime({ fixedStep: 0.01 })
      if (withCamera) runtime.setCamera(new PerspectiveCamera())
      const instance = await runtime.loadEffect({
        path: 'fast-forward.json',
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_rate_steady': { spawn_rate: 20, max_particles: 100 },
              'minecraft:emitter_lifetime_once': { active_time: 1 },
              'minecraft:particle_lifetime_expression': { max_lifetime: 1 }
            }
          }
        }
      })
      const renderCount = () => instance.billboardBatch?.count ?? 0
      runtime.advanceEffectTo(instance, 0.5)
      expect(instance.particles.length).toBeGreaterThan(0)
      expect(renderCount()).toBe(instance.particles.length)
      runtime.advanceEffectTo(instance, 2)
      expect(instance.particles).toHaveLength(0)
      expect(renderCount()).toBe(0)
      runtime.dispose()
    }
  )

  it('keeps a completed root effect replayable for reset and seek', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect(
      {
        path: 'replayable.json',
        source: {
          particle_effect: {
            description: { basic_render_parameters: {} },
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:emitter_lifetime_once': { active_time: 0.1 },
              'minecraft:particle_lifetime': { max_lifetime: 0.1 }
            }
          }
        }
      },
      { retainOnCompletion: true }
    )

    runtime.advance(0.2)
    expect(instance.finished).toBe(true)
    expect(runtime.effects.has(instance)).toBe(true)

    await runtime.reset()
    expect(instance.finished).toBe(false)
    expect(instance.timeSeconds).toBe(0)

    await runtime.seek(0.05)
    expect(runtime.effects.has(instance)).toBe(true)
    expect(instance.timeSeconds).toBeCloseTo(0.05, 5)

    await runtime.reset()
    expect(instance.timeSeconds).toBe(0)
    expect(instance.finished).toBe(false)
    runtime.dispose()
  })

  it('keeps effect_particle_count live for each effect type', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect({
      path: 'counted.json',
      source: {
        particle_effect: {
          description: { identifier: 'test:counted' },
          components: {
            'minecraft:emitter_rate_steady': {
              spawn_rate: 60,
              max_particles: 16
            },
            'minecraft:emitter_lifetime_once': { active_time: 10 },
            'minecraft:particle_lifetime': { max_lifetime: 10 },
            'minecraft:particle_appearance_billboard': {
              size: [1, 1]
            },
            'minecraft:emitter_lifetime_expression': {
              activation_expression: 'query.effect_particle_count == 0'
            }
          }
        }
      }
    })

    runtime.advance(1 / 60)
    expect(instance.particles).toHaveLength(1)
    runtime.advance(0.25)
    expect(instance.particles).toHaveLength(1)
    runtime.dispose()
  })

  it('forgets a retired clock before the next standalone forward seek', async () => {
    const runtime = new ParticleRuntime()
    try {
      const clock = { id: Symbol() }
      const rewind = vi.fn()
      runtime.registerClock(clock, rewind)
      runtime.advanceTo(clock, 1)
      runtime.unregisterClock(clock)
      const root = await runtime.loadEffect(document('standalone.json'))
      runtime.advance(1 / 60)
      const restart = vi.spyOn(root, 'seek')
      await runtime.seek(0.5)
      expect(restart).not.toHaveBeenCalled()
      expect(root.elapsedTimeSeconds).toBeCloseTo(0.5)
      runtime.advanceTo(clock, 0)
      expect(rewind).not.toHaveBeenCalled()
    } finally {
      runtime.dispose()
    }
  })

  it('keeps clock-scoped effects out of standalone playback and isolates clocks', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const clockA = { id: Symbol('clock-a') }
    const clockB = { id: Symbol('clock-b') }
    const source = {
      path: 'clocked.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_steady': { spawn_rate: 0 },
            'minecraft:emitter_lifetime_once': { active_time: 10 }
          }
        }
      }
    }
    const standalone = await runtime.loadEffect({ ...source, path: 'standalone.json' })
    const first = await runtime.loadEffect(source, { clock: clockA, clockStart: 0 })
    const second = await runtime.loadEffect(
      { ...source, path: 'clocked-b.json' },
      { clock: clockB, clockStart: 0 }
    )

    runtime.advance(0.2)
    expect(standalone.timeSeconds).toBeCloseTo(0.2, 5)
    expect(first.timeSeconds).toBe(0)
    expect(second.timeSeconds).toBe(0)

    runtime.advanceTo(clockA, 0.2)
    expect(first.timeSeconds).toBeCloseTo(0.2, 5)
    expect(second.timeSeconds).toBe(0)
    runtime.advanceTo(clockB, 0.35)
    expect(second.timeSeconds).toBeCloseTo(0.35, 5)
    runtime.dispose()
  })

  it('retains clock catch-up time beyond the per-call substep budget', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 8 })
    const clock = { id: Symbol('catch-up-clock') }
    const instance = await runtime.loadEffect(document('catch-up.json'), { clock, clockStart: 0 })

    runtime.advanceTo(clock, 0.25)
    expect(instance.timeSeconds).toBeCloseTo(8 / 60, 5)

    // The discarded remainder must be simulated on the next host update,
    // rather than leaving this instance permanently behind its clock.
    runtime.advanceTo(clock, 0.25 + 1 / 60)
    expect(instance.timeSeconds).toBeCloseTo(0.25 + 1 / 60, 5)
    runtime.dispose()
  })

  it('drops nested events whose source graph was removed while resolving', async () => {
    let resolveChild!: (value: ReturnType<typeof document>) => void
    const childPromise = new Promise<ReturnType<typeof document>>(resolve => {
      resolveChild = resolve
    })
    const child = document('stale-child.json')
    const runtime = new ParticleRuntime({
      assets: {
        resolveParticle: path => (path === child.path ? childPromise : null)
      }
    })
    const parent = await runtime.loadEffect({
      path: 'stale-parent.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime_events': { creation_event: ['spawn_child'] }
          },
          events: {
            spawn_child: { particle_effect: { effect: child.path, type: 'particle' } }
          }
        }
      }
    })

    runtime.removeEffect(parent)
    resolveChild(child)
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect([...runtime.effects].some(effect => effect.path === child.path)).toBe(false)
    runtime.dispose()
  })

  it('deduplicates repeated missing nested particle diagnostics', async () => {
    const runtime = new ParticleRuntime()
    await runtime.loadEffect({
      path: 'missing-parent.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 200 },
            'minecraft:particle_lifetime': { max_lifetime: 1 },
            'minecraft:particle_lifetime_events': { creation_event: ['spawn_missing'] }
          },
          events: {
            spawn_missing: {
              particle_effect: { effect: 'chum:missing', type: 'particle' }
            }
          }
        }
      }
    })
    await new Promise<void>(resolve => setTimeout(resolve, 0))

    expect(
      runtime.diagnostics.filter(entry => entry.code === 'particle-event-effect-missing')
    ).toHaveLength(1)
    runtime.dispose()
  })

  it('renders scrolling credit-style flipbooks with expression-driven instant emission', async () => {
    const texture = textureSource(new Uint8Array(256 * 1015 * 4).fill(255), 256, 1015)
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      assets: { resolveTexture: () => texture }
    })
    const instance = await runtime.loadEffect({
      path: 'credits.json',
      source: {
        particle_effect: {
          description: {
            identifier: 'chum:credits',
            basic_render_parameters: {
              material: 'particles_alpha',
              texture: 'textures/particle/credits'
            }
          },
          components: {
            'minecraft:emitter_rate_instant': {
              num_particles:
                'query.distance_from_camera < 48 && query.effect_particle_count == 0 ? 1 : 0'
            },
            'minecraft:emitter_lifetime_once': { active_time: 31.625 },
            'minecraft:emitter_shape_point': {
              offset: [0, 1, 0],
              direction: [0, 0, 1]
            },
            'minecraft:particle_lifetime_expression': {
              max_lifetime: 31.625,
              expiration_expression:
                'query.distance_from_camera>=48 || query.effect_particle_count > 1'
            },
            'minecraft:particle_initial_speed': 1,
            'minecraft:particle_motion_dynamic': { linear_drag_coefficient: 25 },
            'minecraft:particle_appearance_billboard': {
              size: [1.5, 1.5],
              facing_camera_mode: 'direction_z',
              uv: {
                texture_width: 256,
                texture_height: 1015,
                flipbook: {
                  base_UV: [0, 0],
                  size_UV: [256, 256],
                  step_UV: [0, 1],
                  frames_per_second: 24,
                  max_frame: 759,
                  loop: true
                }
              }
            }
          }
        }
      }
    })

    expect(instance.particles).toHaveLength(1)
    const batch = instance.billboardBatch!
    expect(instance.visible).toBe(true)
    expect(batch.count).toBe(1)
    expect(batch.data[14]).toBeCloseTo(0, 5)
    runtime.advance(1 / 12)
    expect(batch.data[14]).toBeGreaterThan(0)
    runtime.dispose()
  })

  it('does not mirror textures for locator attachments', async () => {
    const locator = new Group()
    locator.position.set(10, 20, -4)
    locator.updateWorldMatrix(true, false)
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect(
      {
        path: 'locator-offset.json',
        source: {
          particle_effect: {
            description: { identifier: 'locator-offset' },
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:emitter_shape_point': { offset: [1, 1, 0] },
              'minecraft:particle_initial_speed': 0,
              'minecraft:particle_appearance_billboard': {
                facing_camera_mode: 'emitter_transform_xy'
              }
            }
          }
        }
      },
      {
        attachment: { transform: locator, mode: 'locator' }
      }
    )

    const locatorBatch = instance.billboardBatch!
    expect(locatorBatch.data[15]).toBeGreaterThan(0)
    runtime.dispose()
  })

  it('places locator particles using the Bedrock-local basis and locator transform', async () => {
    const locator = new Group()
    locator.position.set(10, 20, -4)
    locator.rotation.y = Math.PI / 2
    locator.updateWorldMatrix(true, false)
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect(
      {
        path: 'locator-position.json',
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:emitter_shape_point': { offset: [1, 1, 2] },
              'minecraft:particle_initial_speed': 0
            }
          }
        }
      },
      {
        attachment: { transform: locator, mode: 'locator' }
      }
    )

    const particle = instance.particles[0]!
    expect(particle.localPosition.toArray()).toEqual([-16, -16, 32])
    expect(particle.worldPosition.x).toBeCloseTo(42, 5)
    expect(particle.worldPosition.y).toBeCloseTo(4, 5)
    expect(particle.worldPosition.z).toBeCloseTo(12, 5)
    runtime.dispose()
  })

  it('starts clocked effect age at its authored event time', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const clock = { id: Symbol('event-clock') }
    const instance = await runtime.loadEffect(
      {
        path: 'event-start.json',
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_rate_steady': { spawn_rate: 0 },
              'minecraft:emitter_lifetime_once': { active_time: 10 }
            }
          }
        }
      },
      { clock, clockStart: 0.5 }
    )

    runtime.advanceTo(clock, 0.75)
    expect(instance.timeSeconds).toBeCloseTo(0.25, 5)
    runtime.dispose()
  })

  it('propagates clock context and relative time to nested particle effects', async () => {
    const clock = { id: Symbol('nested-clock') }
    const child = {
      path: 'clock-child.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_manual': { max_particles: 4 },
            'minecraft:emitter_lifetime_once': { active_time: 10 }
          }
        }
      }
    }
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      assets: { resolveParticle: path => (path === child.path ? child : null) }
    })
    const parent = await runtime.loadEffect(
      {
        path: 'clock-parent.json',
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:emitter_rate_steady': { spawn_rate: 0 },
              'minecraft:emitter_lifetime_once': { active_time: 10 },
              'minecraft:particle_lifetime_events': { creation_event: ['spawn_child'] }
            },
            events: {
              spawn_child: { particle_effect: { effect: child.path, type: 'particle' } }
            }
          }
        }
      },
      { clock, clockStart: 0 }
    )

    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const nested = [...runtime.effects].find(
      effect => effect !== parent && effect.path === child.path
    )
    expect(nested!.clock).toBe(clock)
    runtime.advanceTo(clock, 0.25)
    expect(nested!.timeSeconds).toBeCloseTo(0.25, 5)
    runtime.dispose()
  })

  it('replays spawned particle timelines at their event-relative time', async () => {
    const child = {
      path: 'timeline-child.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime': { max_lifetime: 1 },
            'minecraft:particle_lifetime_events': { timeline: { '0.2': 'grow' } },
            'minecraft:particle_appearance_billboard': { size: ['1 + variable.grow', 1] }
          },
          events: { grow: { expression: 'variable.grow = 2' } }
        }
      }
    }
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      assets: { resolveParticle: path => (path === child.path ? child : null) }
    })
    const parent = await runtime.loadEffect({
      path: 'timeline-parent.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime': { max_lifetime: 1 },
            'minecraft:particle_lifetime_events': { timeline: { '0.1': 'spawn_child' } }
          },
          events: {
            spawn_child: { particle_effect: { effect: child.path, type: 'particle' } }
          }
        }
      }
    })

    await runtime.seek(0.5)
    const childInstance = [...runtime.effects].find(
      effect => effect !== parent && effect.path === child.path
    )
    expect(childInstance!.timeSeconds).toBeCloseTo(0.4, 5)
    expect(childInstance!.particles[0]!.size.x).toBeCloseTo(3 * BEDROCK_MODEL_UNITS_PER_BLOCK, 5)
    runtime.dispose()
  })

  it('renders a particle_effect event response as a child preview effect', async () => {
    const texture = textureSource(new Uint8Array([255, 255, 255, 255]), 1, 1)
    const child = {
      path: 'event-child.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'event-child-atlas' } },
          components: {
            'minecraft:emitter_rate_manual': { max_particles: 4 },
            'minecraft:particle_lifetime': { max_lifetime: 1 }
          }
        }
      }
    }
    const resolveParticle = vi.fn((reference: string) =>
      reference === 'demo:event-child' ? child : null
    )
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      assets: {
        resolveParticle,
        resolveTexture: () => texture
      }
    })
    const parent = await runtime.loadEffect({
      path: 'event-parent.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime_events': { creation_event: ['spawn_child'] }
          },
          events: {
            spawn_child: { particle_effect: { effect: 'demo:event-child', type: 'particle' } }
          }
        }
      }
    })

    expect(resolveParticle).toHaveBeenCalledWith('demo:event-child', 'event-parent.json')
    expect(resolveParticle).toHaveBeenCalledOnce()
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const childInstance = [...runtime.effects].find(
      effect => effect !== parent && effect.path === child.path
    )
    expect(childInstance!.visible).toBe(true)
    expect(childInstance!.particles).toHaveLength(1)
    expect(childInstance!.billboardBatch!.count).toBe(1)
    runtime.dispose()
  })

  it('removes particles that leave a kill plane from the preview origin', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect({
      path: 'kill-plane.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_kill_plane': [0, 1, 0, 0],
            'minecraft:particle_initial_speed': 0,
            'minecraft:particle_motion_dynamic': { linear_acceleration: [0, -1, 0] }
          }
        }
      }
    })

    expect(instance.particles).toHaveLength(1)
    runtime.advance(1 / 60)
    expect(instance.particles).toHaveLength(0)
    runtime.dispose()
  })

  it('preserves the playhead while resimulating an updated particle source', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect(document('smoke.json'))

    runtime.advance(0.5)
    expect(instance.timeSeconds).toBeCloseTo(0.5, 5)

    const result = await runtime.particleUpdated({
      path: 'smoke.json',
      kind: 'particle',
      revision: 1,
      content: document('smoke.json')
    })

    expect(result.resynchronized).toBe(true)
    expect(instance.timeSeconds).toBeCloseTo(0.5, 5)
    runtime.dispose()
  })

  it('refreshes root sources through the shared dependency resolver', async () => {
    let current = document('refresh-root.json')
    const resolveParticle = vi.fn(() => current)
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      assets: { resolveParticle }
    })
    const instance = await runtime.loadEffect(current)
    runtime.advance(0.25)

    current = document('refresh-root.json')
    current.source.particle_effect.description.identifier = 'refresh-root-v2'
    const result = await runtime.particleUpdated({
      path: 'refresh-root.json',
      kind: 'particle',
      revision: 1
    })

    expect(result.resynchronized).toBe(true)
    expect(resolveParticle).toHaveBeenCalledWith('refresh-root.json', 'refresh-root.json')
    expect(instance.definition.identifier).toBe('refresh-root-v2')
    runtime.dispose()
  })

  it('invalidates every transitive particle dependency', async () => {
    const sources = new Map([
      ['root.json', document('root.json', ['middle.json'])],
      ['middle.json', document('middle.json', ['leaf.json'])],
      ['leaf.json', document('leaf.json')]
    ])
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      assets: {
        resolveParticle: path => sources.get(path) ?? null
      }
    })
    const instance = await runtime.loadEffect(sources.get('root.json')!)
    runtime.advance(0.25)

    const result = await runtime.particleUpdated({
      path: 'leaf.json',
      kind: 'particle',
      revision: 2,
      content: document('leaf.json')
    })

    expect(result.resynchronized).toBe(true)
    expect(result.affectedPaths).toEqual(expect.arrayContaining(['leaf.json', 'root.json']))
    expect(instance.timeSeconds).toBeCloseTo(0.25, 5)
    runtime.dispose()
  })

  it('keeps Molang blocks and quoted semicolons together during initialization', async () => {
    const runtime = new ParticleRuntime()
    try {
      const instance = await runtime.loadEffect({
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_initialization': {
                creation_expression: "loop(2,{v.count=v.count+1;}); v.label='left;right';"
              },
              'minecraft:emitter_rate_instant': { num_particles: 1 }
            }
          }
        }
      })
      expect(instance.particles[0]!.variables.count).toBe(2)
      expect(instance.particles[0]!.variables.label).toBe('left;right')
    } finally {
      runtime.dispose()
    }
  })

  it('shares pre-effect variables with the first instant burst', async () => {
    const runtime = new ParticleRuntime()
    try {
      const instance = await runtime.loadEffect(
        {
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_rate_instant': { num_particles: 1 },
                'minecraft:particle_appearance_billboard': { size: ['variable.width', 1] }
              }
            }
          }
        },
        { preEffectExpression: 'variable.width = 3' }
      )
      expect(instance.particles[0]!.size.x).toBe(3 * BEDROCK_MODEL_UNITS_PER_BLOCK)
    } finally {
      runtime.dispose()
    }
  })

  it('commits replacement pixels while keeping the effect paused', async () => {
    const pixels = (red: number) => ({
      imageData: { data: new Uint8Array([red, 0, 0, 255]), width: 1, height: 1 }
    })
    const runtime = new ParticleRuntime({ assets: { resolveTexture: () => pixels(10) } })
    try {
      const path = 'textures/particle/smoke'
      const instance = await runtime.loadEffect(document('smoke.json', [], path))
      expect(instance.textureStatus.state).toBe('ready')
      instance.pause()
      await runtime.textureUpdated({ path, kind: 'texture', revision: 1, content: pixels(20) })
      expect(instance.textureStatus.state).toBe('ready')
      expect(instance.active).toBe(false)
      const batch = instance.billboardBatch!
      expect((batch.texture as { data: Uint8Array }).data[0]).toBe(20)
    } finally {
      runtime.dispose()
    }
  })

  it('publishes the new emitter age before each loop creation script', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.25 })
    try {
      const instance = await runtime.loadEffect({
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_lifetime_looping': { active_time: 1 },
              'minecraft:emitter_initialization': {
                creation_expression: 'variable.at_creation = variable.emitter_age'
              },
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:particle_lifetime_expression': { max_lifetime: 0.5 }
            }
          }
        }
      })
      expect(instance.particles[0]!.variables.at_creation).toBe(0)
      for (let step = 0; step < 4; step++) instance.advance(0.25)
      expect(instance.particles[0]!.variables.at_creation).toBe(0)
    } finally {
      runtime.dispose()
    }
  })

  it('plays the creation sound once when replacing a running effect', async () => {
    const onSoundEvent = vi.fn()
    const runtime = new ParticleRuntime({ onSoundEvent })
    const source = (size: number) => ({
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_lifetime_looping': { active_time: 1 },
            'minecraft:emitter_lifetime_events': { creation_event: 'click' },
            'minecraft:particle_appearance_billboard': { size: [size, 1] }
          },
          events: { click: { sound_effect: { event_name: 'random.click' } } }
        }
      }
    })
    try {
      const instance = await runtime.loadEffect(source(1))
      instance.advance(0.25)
      onSoundEvent.mockClear()
      await instance.replace(source(2))
      expect(onSoundEvent).toHaveBeenCalledTimes(1)
      expect(instance.timeSeconds).toBeCloseTo(0.25)
    } finally {
      runtime.dispose()
    }
  })

  it('rejects playback changes from a running particle callback', async () => {
    let replace: Promise<void> | undefined
    let play: Promise<void> | undefined
    const runtime = new ParticleRuntime({
      onSoundEvent: () => {
        expect(() => instance.stop()).toThrow(/during a particle step/)
        replace = instance.replace(document('other'))
        play = instance.play()
      }
    })
    const instance = await runtime.loadEffect({
      source: {
        particle_effect: {
          components: { 'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'click' } } },
          events: { click: { sound_effect: { event_name: 'random.click' } } }
        }
      }
    })
    try {
      instance.advance(0.25)
      await expect(replace).rejects.toThrow(/during a particle step/)
      await expect(play).rejects.toThrow(/during a particle step/)
      expect(instance.timeSeconds).toBe(0.25)
    } finally {
      runtime.dispose()
    }
  })

  it('preserves the paused batch until replacement pixels are ready', async () => {
    let finish!: (value: null) => void
    const loading = new Promise<null>(resolve => {
      finish = resolve
    })
    const runtime = new ParticleRuntime({ assets: { resolveTexture: () => loading } })
    const source = (count: number, texture?: string) => ({
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture } },
          components: { 'minecraft:emitter_rate_instant': { num_particles: count } }
        }
      }
    })
    try {
      const instance = await runtime.loadEffect(source(1))
      instance.advance(0.25)
      instance.pause()
      const batch = instance.billboardBatch!
      const replacement = instance.replace(source(3, 'new'))
      await Promise.resolve()
      expect(batch.count).toBe(1)
      finish(null)
      await replacement
      expect(instance.active).toBe(false)
      expect(instance.timeSeconds).toBeCloseTo(0.25)
      expect(instance.billboardBatch!.count).toBe(3)
    } finally {
      finish(null)
      runtime.dispose()
    }
  })

  it.each([
    'replace',
    'first load',
    'first load redraw',
    'seek',
    'delayed play',
    'delayed seek',
    'seek during replacement',
    'forward during replacement',
    'tick during replacement',
    'replace during refresh'
  ])('evaluates UV writes once during %s', async mode => {
    let finish!: (value: null) => void
    const pending = new Promise<null>(resolve => {
      finish = resolve
    })
    let delay = false
    const runtime = new ParticleRuntime({
      fixedStep: 0.25,
      assets: { resolveTexture: path => (delay || path === 'delayed' ? pending : null) }
    })
    const source = (texture: string) => ({
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture } },
          components: {
            'minecraft:emitter_rate_steady': { spawn_rate: 4, max_particles: 1 },
            'minecraft:particle_lifetime_expression': { max_lifetime: 2 },
            'minecraft:particle_motion_dynamic': { linear_acceleration: ['v.r', 0, 0] },
            'minecraft:particle_appearance_billboard': {
              uv: { uv: ['v.r=v.r+1; return v.r;', 0], uv_size: [1, 1] }
            }
          }
        }
      }
    })
    try {
      const initialLoad = mode.startsWith('first load') || mode.startsWith('delayed')
      const instance = initialLoad
        ? runtime.attachEffect({ autoStart: false }, source('delayed'))
        : await runtime.loadEffect(source('first'))
      const playing = initialLoad ? instance.play() : undefined
      if (mode.startsWith('delayed')) {
        if (mode === 'delayed play') runtime.advance(0.25)
        await runtime.seek(0.25)
        finish(null)
        await playing
        expect(instance.particles[0]!.variables.r).toBe(1)
        runtime.advance(0.25)
        expect(instance.particles[0]!.worldPosition.x).toBe(1)
        return
      }
      if (mode === 'seek') {
        runtime.advance(0.25)
        delay = true
        const refresh = instance.updateTexture()
        await runtime.seek(0.5)
        expect(instance.particles[0]!.variables.r).toBe(2)
        runtime.advance(0.25)
        expect(instance.particles[0]!.worldPosition.x).toBe(4)
        finish(null)
        await refresh
        return
      }
      runtime.advance(0.5)
      delay = mode === 'replace during refresh'
      const refresh = delay ? instance.updateTexture() : undefined
      const replacement = instance.replace(
        source(delay ? 'first' : mode.endsWith('during replacement') ? 'delayed' : 'other')
      )
      if (mode === 'first load redraw') instance.updateFacingRotation(new PerspectiveCamera())
      if (mode === 'seek during replacement') await runtime.seek(0.5)
      if (mode === 'forward during replacement') await runtime.seek(1)
      if (mode === 'tick during replacement') runtime.advance(0.25)
      finish(null)
      await replacement
      await refresh
      await playing
      if (mode === 'tick during replacement') {
        expect(instance.particles[0]!.variables.r).toBe(3)
        runtime.advance(0.25)
        expect(instance.particles[0]!.worldPosition.x).toBe(10)
        return
      }
      if (mode === 'forward during replacement') {
        expect(instance.particles[0]!.variables.r).toBe(4)
        runtime.advance(0.25)
        expect(instance.particles[0]!.worldPosition.x).toBe(20)
        return
      }
      expect(instance.particles[0]!.variables.r).toBe(2)
      runtime.advance(0.25)
      expect(instance.particles[0]!.worldPosition.x).toBe(4)
    } finally {
      runtime.dispose()
    }
  })

  it.each([true, false])(
    'samples UV on the edited effect clock before a delayed texture arrives (write %s)',
    async write => {
      let now = 0
      const beforeStep = (time: number) => {
        now = time
      }
      let finish!: (value: ReturnType<typeof textureSource>) => void
      const pending = new Promise<ReturnType<typeof textureSource>>(resolve => {
        finish = resolve
      })
      const runtime = new ParticleRuntime({
        fixedStep: 0.25,
        molang: { query: { anim_time: () => now } },
        assets: { resolveTexture: path => (path === 'delayed' ? pending : null) }
      })
      try {
        const instance = await runtime.loadEffect(document('first'), { beforeStep })
        runtime.advance(0.5)
        instance.pause()
        await runtime.loadEffect(document('other'), { beforeStep })
        const replacement = instance.replace({
          source: {
            particle_effect: {
              description: { basic_render_parameters: { texture: 'delayed' } },
              components: {
                'minecraft:emitter_rate_steady': { spawn_rate: 4, max_particles: 1 },
                'minecraft:particle_lifetime_expression': { max_lifetime: 2 },
                'minecraft:particle_motion_dynamic': { linear_acceleration: ['v.r', 0, 0] },
                'minecraft:particle_appearance_billboard': {
                  uv: {
                    uv: [write ? 'v.r=q.anim_time; return v.r*8;' : 'q.anim_time*8', 0],
                    uv_size: [2, 1]
                  }
                }
              }
            }
          }
        })
        runtime.advance(0.25)
        finish(textureSource(new Uint8Array(32), 8, 1))
        await replacement
        const particle = instance.particles[0]!
        expect(particle.uvX).toBe(0.5)
        if (!write) return
        expect(particle.variables.r).toBe(0.5)
        instance.seekForward(0.75)
        expect(particle.worldPosition.x).toBe(1)
      } finally {
        runtime.dispose()
      }
    }
  )

  it('publishes instant particles when the initial step pauses replay', async () => {
    const runtime = new ParticleRuntime()
    let pause = false
    const instance = await runtime.loadEffect(document('effect'), {
      beforeStep: time => {
        if (pause && time === 0) instance.pause()
      }
    })
    try {
      instance.advance(0.25)
      pause = true
      await instance.replace({
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:particle_appearance_billboard': {
                uv: { uv: ['v.r=v.r+1; return v.r;', 0], uv_size: [1, 1] }
              }
            }
          }
        }
      })
      expect(instance.particles).toHaveLength(1)
      expect(instance.billboardBatch!.count).toBe(1)
    } finally {
      runtime.dispose()
    }
  })

  it('keeps the newer seek when a texture load finishes after rewind', async () => {
    let finish!: (value: null) => void
    const pending = new Promise<null>(resolve => {
      finish = resolve
    })
    let delay = false
    const runtime = new ParticleRuntime({
      fixedStep: 0.25,
      assets: { resolveTexture: () => (delay ? pending : null) }
    })
    try {
      const instance = await runtime.loadEffect(document('effect', [], 'atlas'))
      runtime.advance(0.5)
      delay = true
      const refresh = runtime.textureUpdated({ path: 'atlas.png', kind: 'texture', revision: 1 })
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      const rewind = runtime.seek(0.25)
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      const seek = runtime.seek(0.75)
      finish(null)
      await Promise.all([refresh, rewind, seek])
      expect(instance.timeSeconds).toBeCloseTo(0.75)
      expect(instance.elapsedTimeSeconds).toBeCloseTo(0.75)
    } finally {
      runtime.dispose()
    }
  })

  it.each(['replace', 'rewind'])('finishes a pending texture after another %s', async mode => {
    let finish!: (value: ReturnType<typeof textureSource>) => void
    const pending = new Promise<ReturnType<typeof textureSource>>(resolve => {
      finish = resolve
    })
    const runtime = new ParticleRuntime({ assets: { resolveTexture: () => pending } })
    try {
      const instance = await runtime.loadEffect(document('effect'))
      instance.advance(0.5)
      const next = document('effect', [], 'next')
      const first = instance.replace(next)
      const second = mode === 'replace' ? instance.replace(next) : runtime.seek(0.25)
      finish(textureSource(new Uint8Array(4), 1, 1))
      await Promise.all([first, second])
      expect(instance.textureStatus).toMatchObject({ state: 'ready', reference: 'next' })
      if (mode === 'rewind') expect(instance.timeSeconds).toBeCloseTo(0.25)
    } finally {
      runtime.dispose()
    }
  })

  it('reloads a replacement texture after replay throws', async () => {
    const runtime = new ParticleRuntime({
      assets: { resolveTexture: () => textureSource(new Uint8Array(4), 1, 1) },
      onSoundEvent: () => {
        throw new Error('sound failed')
      }
    })
    try {
      const instance = await runtime.loadEffect(document('effect'))
      instance.advance(0.5)
      await expect(
        instance.replace({
          source: {
            particle_effect: {
              description: { basic_render_parameters: { texture: 'next' } },
              components: {
                'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'click' } }
              },
              events: { click: { sound_effect: { event_name: 'random.click' } } }
            }
          }
        })
      ).rejects.toThrow('sound failed')
      await instance.reset()
      expect(instance.textureStatus).toMatchObject({ state: 'ready', reference: 'next' })
    } finally {
      runtime.dispose()
    }
  })

  it('allows restarting after a failed particle callback', async () => {
    const runtime = new ParticleRuntime({ onSoundEvent: () => instance.stop() })
    const instance = await runtime.loadEffect({
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime_events': { timeline: { '0.25': 'click' } }
          },
          events: { click: { sound_effect: { event_name: 'random.click' } } }
        }
      }
    })
    try {
      expect(() => instance.advance(0.25)).toThrow(/during a particle step/)
      await instance.play()
      expect(instance.active).toBe(true)
    } finally {
      runtime.dispose()
    }
  })

  it.each(['instant', 'manual'])('unwinds a failed %s particle creation callback', async mode => {
    const runtime = new ParticleRuntime({
      onSoundEvent: vi.fn().mockImplementationOnce(() => {
        throw new Error('failed sound')
      })
    })
    const instance = await runtime.loadEffect(document('effect'))
    const replacement = {
      source: {
        particle_effect: {
          components: {
            ['minecraft:emitter_rate_' + mode]: { num_particles: 1, max_particles: 1 },
            'minecraft:particle_lifetime_events': { creation_event: 'click' }
          },
          events: { click: { sound_effect: { event_name: 'random.click' } } }
        }
      }
    }
    try {
      if (mode === 'manual') {
        await instance.replace(replacement)
        expect(() => instance.emit()).toThrow('failed sound')
      } else await expect(instance.replace(replacement)).rejects.toThrow('failed sound')
      await instance.play(false)
      expect(instance.active).toBe(true)
    } finally {
      runtime.dispose()
    }
  })

  it('guards playback while preparing UV writes on a new texture', async () => {
    let nested: Promise<void> | undefined
    const runtime = new ParticleRuntime({
      fixedStep: 0.25,
      molang: {
        query: {
          restart: () => {
            nested = instance.play(false)
            return 0
          }
        }
      }
    })
    const instance = await runtime.loadEffect(document('first'))
    try {
      instance.advance(0.25)
      await instance.replace({
        source: {
          particle_effect: {
            description: { basic_render_parameters: { texture: 'new' } },
            components: {
              'minecraft:emitter_rate_steady': { spawn_rate: 4, max_particles: 1 },
              'minecraft:particle_appearance_billboard': {
                uv: { uv: ['v.r=q.restart(); return v.r;', 0], uv_size: [1, 1] }
              }
            }
          }
        }
      })
      await expect(nested).rejects.toThrow(/during a particle step/)
      expect(instance.timeSeconds).toBeCloseTo(0.25)
    } finally {
      runtime.dispose()
    }
  })

  it('guards playback during emitter creation expressions', async () => {
    let nested: Promise<void> | undefined
    const runtime = new ParticleRuntime({
      molang: {
        query: {
          restart: () => {
            nested = instance.replace(document('other'), false)
            return 0
          }
        }
      }
    })
    const instance = await runtime.loadEffect(document('first'))
    try {
      instance.advance(0.5)
      await instance.replace({
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_initialization': { creation_expression: 'q.restart()' }
            }
          }
        }
      })
      await expect(nested).rejects.toThrow(/during a particle step/)
    } finally {
      runtime.dispose()
    }
  })

  it('guards playback during the initial beforeStep callback', async () => {
    let nested: Promise<void> | undefined
    let restart = false
    const runtime = new ParticleRuntime()
    const instance = await runtime.loadEffect(document('effect'), {
      beforeStep: () => {
        if (restart) {
          restart = false
          nested = instance.play(false)
        }
      }
    })
    try {
      restart = true
      await instance.replace(document('next'))
      await expect(nested).rejects.toThrow(/during a particle step/)
    } finally {
      runtime.dispose()
    }
  })

  it('updates textures without resetting the simulation', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect(document('smoke.json', [], 'textures/particle/smoke'))
    runtime.advance(0.25)

    const result = await runtime.textureUpdated({
      path: 'textures/particle/smoke',
      kind: 'texture',
      revision: 'texture-1'
    })

    expect(result.affectedPaths).toEqual(['smoke.json'])
    expect(instance.timeSeconds).toBeCloseTo(0.25, 5)
    runtime.dispose()
  })

  it('evaluates Molang billboard sizes and always supplies fallback texture data', async () => {
    const runtime = new ParticleRuntime()
    const instance = await runtime.loadEffect({
      path: 'molang-size.json',
      source: {
        particle_effect: {
          description: {
            basic_render_parameters: {}
          },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_appearance_billboard': {
              size: ['0.25 + 0.25', '0.5']
            }
          }
        }
      }
    })

    const particle = instance.particles[0]
    expect(Number.isNaN(particle!.size.x)).toBe(false)
    expect(Number.isNaN(particle!.size.y)).toBe(false)
    expect(instance.textureStatus.state).toBe('fallback')
    runtime.dispose()
  })

  it('continues simulating particles after once emission ends', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect({
      path: 'once.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:emitter_lifetime_once': { active_time: 0.1 },
            'minecraft:particle_lifetime': { max_lifetime: 1 },
            'minecraft:particle_initial_speed': { value: 1 },
            'minecraft:particle_motion_dynamic': { linear_speed: 1 },
            'minecraft:emitter_shape_point': { direction: [0, 1, 0] }
          }
        }
      }
    })

    runtime.advance(0.1)
    const positionAfterEmission = instance.particles[0]?.worldPosition.y
    expect(instance.active).toBe(true)
    expect(positionAfterEmission).toBeGreaterThan(0)

    runtime.advance(0.1)
    expect(instance.particles[0]?.worldPosition.y).toBeGreaterThan(positionAfterEmission ?? 0)

    runtime.advance(1)
    expect(instance.active).toBe(false)
    expect(instance.particles).toHaveLength(0)
    runtime.dispose()
  })

  it('accepts raw binary texture updates', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect(
      document('binary-texture.json', [], 'textures/particle/smoke')
    )

    const result = await runtime.textureUpdated({
      path: 'textures/particle/smoke.png',
      kind: 'texture',
      revision: 'texture-bytes-1',
      content: new Uint8Array([137, 80, 78, 71])
    })

    expect(result.affectedPaths).toEqual(['binary-texture.json'])
    expect(instance.definition.texture).toBe('textures/particle/smoke')
    runtime.dispose()
  })

  it('hands the shader stored texture colors, which it tints and writes unconverted', async () => {
    const image = {
      imageData: { data: new Uint8Array([200, 100, 50, 255]), width: 1, height: 1 }
    }
    const decoded = textureSource(new Uint8Array(4), 1, 1)
    decoded.colorSpace = 'srgb'
    for (const source of [image, decoded, null]) {
      const runtime = new ParticleRuntime({ assets: { resolveTexture: () => source } })
      const instance = await runtime.loadEffect(document('colors.json', [], 'textures/particle/a'))
      const batch = instance.billboardBatch!
      if (source === image) expect(batch.texture).toBe(image.imageData)
      else if (source === decoded) expect(batch.texture).toBe(decoded.image)
      else expect(batch.texture).toMatchObject({ width: 2, height: 2 })
      runtime.dispose()
    }
    expect(decoded.colorSpace).toBe('srgb')
  })

  it.each([
    {
      name: 'applies billboard atlas UVs without mutating the source texture',
      path: 'atlas.json',
      dimensions: { texture_width: 32, texture_height: 16 }
    },
    {
      name: 'uses decoded image dimensions when billboard atlas dimensions are omitted',
      path: 'atlas-without-size.json',
      dimensions: {}
    }
  ])('$name', async ({ path, dimensions }) => {
    const sourceTexture = textureSource(new Uint8Array(32 * 16 * 4), 32, 16)
    const runtime = new ParticleRuntime({
      assets: { resolveTexture: () => sourceTexture }
    })
    const instance = await runtime.loadEffect({
      path,
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'atlas' } },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_appearance_billboard': {
              uv: { uv: [16, 8], uv_size: [8, 4], ...dimensions }
            }
          }
        }
      }
    })

    const batch = instance.billboardBatch!
    const uv = batch.data
    expect(uv[13]).toBeCloseTo(0.5)
    expect(uv[14]).toBeCloseTo(0.5)
    expect(uv[15]).toBeCloseTo(0.25)
    expect(uv[16]).toBeCloseTo(0.25)
    expect(sourceTexture.repeat.x).toBe(1)
    runtime.dispose()
  })

  it('handles the authored instant and steady particle counts together', async () => {
    const sourceTexture = textureSource(new Uint8Array(80 * 16 * 4), 80, 16)
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      maxParticles: 1000,
      assets: { resolveTexture: () => sourceTexture }
    })
    const instant = await runtime.loadEffect({
      path: 'effect-instant.json',
      source: {
        format_version: '1.10.0',
        particle_effect: {
          description: {
            basic_render_parameters: {
              material: 'particles_blend',
              texture: 'textures/particle/atlas-a'
            }
          },
          curves: {
            'variable.size': {
              type: 'linear',
              input: 'variable.particle_age/variable.particle_lifetime',
              horizontal_range: 1,
              nodes: [
                0, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.44, 0.38, 0.32, 0.25, 0.19, 0.13, 0.07, 0
              ]
            }
          },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 250 },
            'minecraft:emitter_lifetime_once': { active_time: 1 },
            'minecraft:emitter_shape_sphere': {
              radius: 'math.random(0.5,1.5)',
              surface_only: true,
              direction: 'outwards'
            },
            'minecraft:particle_lifetime_expression': { max_lifetime: 'math.random(0.25,1)' },
            'minecraft:particle_initial_speed': 'math.random(1,4)',
            'minecraft:particle_motion_dynamic': {
              linear_acceleration: [0, 5, 0],
              linear_drag_coefficient: 1
            },
            'minecraft:particle_appearance_billboard': {
              size: ['variable.size', 'variable.size'],
              facing_camera_mode: 'rotate_xyz',
              uv: {
                texture_width: 80,
                texture_height: 16,
                uv: ['math.round(variable.particle_random_1*2)*16', 0],
                uv_size: [16, 16]
              }
            }
          }
        }
      }
    })
    const steady = await runtime.loadEffect({
      path: 'effect-steady.json',
      source: {
        format_version: '1.10.0',
        particle_effect: {
          description: {
            basic_render_parameters: {
              material: 'particles_alpha',
              texture: 'textures/particle/atlas-b'
            }
          },
          components: {
            'minecraft:emitter_rate_steady': { spawn_rate: 100, max_particles: 100 },
            'minecraft:emitter_lifetime_once': { active_time: 1 },
            'minecraft:emitter_shape_disc': { radius: 2, direction: [0, 1, 0] },
            'minecraft:particle_lifetime_expression': { max_lifetime: 'math.random(0.5,1)' },
            'minecraft:particle_initial_speed': 'math.random(1,4)',
            'minecraft:particle_motion_dynamic': {
              linear_acceleration: [0, 5, 0],
              linear_drag_coefficient: 1
            },
            'minecraft:particle_appearance_billboard': {
              size: ['0.25', '0.25'],
              facing_camera_mode: 'rotate_xyz',
              uv: {
                texture_width: 64,
                texture_height: 16,
                uv: ['math.round(variable.particle_random_1*3)*16', 0],
                uv_size: [16, 16]
              }
            }
          }
        }
      }
    })
    expect(instant.particles).toHaveLength(250)
    expect(steady.particles).toHaveLength(0)
    runtime.advance(0.1)
    expect(instant.particles.length).toBeGreaterThan(0)
    expect(steady.particles.length).toBeGreaterThan(0)
    expect(steady.particles.length).toBeLessThanOrEqual(100)
    runtime.dispose()
  })

  it('ignores stale numeric revisions and disposed updates', async () => {
    const runtime = new ParticleRuntime()
    const instance = await runtime.loadEffect(document('revision.json'))
    const first = await runtime.particleUpdated({
      path: 'revision.json',
      kind: 'particle',
      revision: 2,
      content: document('revision.json')
    })
    const stale = await runtime.particleUpdated({
      path: 'revision.json',
      kind: 'particle',
      revision: 1,
      content: document('revision.json')
    })
    expect(first.resynchronized).toBe(true)
    expect(stale.resynchronized).toBe(false)
    runtime.dispose()
    const disposed = await runtime.textureUpdated({
      path: 'textures/particle/missing',
      kind: 'texture',
      revision: 3
    })
    expect(disposed.affectedPaths).toEqual([])
    expect(instance.active).toBe(false)
  })

  it('billboards particles in the local space of an animated attachment', async () => {
    const runtime = new ParticleRuntime()
    const attachment = new Group()
    attachment.rotation.set(0.2, 0.7, -0.15)
    const instance = await runtime.loadEffect(
      {
        path: 'billboard.json',
        source: {
          particle_effect: {
            description: { basic_render_parameters: {} },
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:emitter_lifetime_once': { active_time: 10 }
            }
          }
        }
      },
      { attachment: { transform: attachment } }
    )
    const camera = new PerspectiveCamera(70, 1, 0.1, 100)
    camera.rotation.set(-0.25, 0.45, 0.1)
    runtime.setCamera(camera)

    const particle = instance.particles[0]!
    const particleWorld = particle.worldQuaternion
    const cameraWorld = camera.getWorldQuaternion(new Quaternion())
    expect(Math.abs(particleWorld.dot(cameraWorld))).toBeCloseTo(1, 5)

    const batch = instance.billboardBatch!
    const before = batch.data.slice(3, 7)
    camera.rotation.y += 0.4
    runtime.setCamera(camera)
    const after = batch.data.slice(3, 7)
    expect(after).not.toEqual(before)

    runtime.dispose()
  })

  async function moveCameraPastStationaryBillboards(modes: readonly string[], suffix = '') {
    const runtime = new ParticleRuntime()
    const camera = new PerspectiveCamera(70, 1, 0.1, 100)
    camera.position.set(2, 1, 4)
    camera.lookAt(0, 0, 0)
    runtime.setCamera(camera)

    const instances = []
    for (const mode of modes) {
      instances.push(
        await runtime.loadEffect({
          path: `${mode}${suffix}.json`,
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_rate_instant': { num_particles: 1 },
                'minecraft:particle_initial_speed': 0,
                'minecraft:particle_appearance_billboard': {
                  facing_camera_mode: mode,
                  size: [1, 1]
                }
              }
            }
          }
        })
      )
    }

    const before = instances.map(instance => instance.particles[0]!.worldQuaternion.clone())
    camera.position.set(-3, 2, 1)
    camera.lookAt(0, 0, 0)
    runtime.setCamera(camera)
    return { runtime, instances, before }
  }

  it('keeps emitter-transform planes in emitter space when the camera moves', async () => {
    const modes = [
      ['emitter_transform_xy', new Vector3(0, 0, 1)],
      ['emitter_transform_xz', new Vector3(0, 1, 0)],
      ['emitter_transform_yz', new Vector3(1, 0, 0)]
    ] as const
    const { runtime, instances, before } = await moveCameraPastStationaryBillboards(
      modes.map(([mode]) => mode)
    )

    for (let index = 0; index < instances.length; index++) {
      const particle = instances[index]!.particles[0]!
      const expectedNormal = modes[index]![1]
      const normal = new Vector3(0, 0, 1).applyQuaternion(particle.worldQuaternion).normalize()
      expect(
        normal.dot(expectedNormal),
        `${modes[index]![0]} normal=${normal.toArray()}`
      ).toBeCloseTo(1, 5)
      expect(Math.abs(before[index]!.dot(particle.worldQuaternion))).toBeCloseTo(1, 5)
    }
    runtime.dispose()
  })

  it('does not use the camera for direction billboards with zero velocity', async () => {
    const modes = ['direction_x', 'direction_y', 'direction_z'] as const
    const { runtime, instances, before } = await moveCameraPastStationaryBillboards(modes, '-zero')

    for (let index = 0; index < instances.length; index++) {
      const particle = instances[index]!.particles[0]!
      expect(Number.isFinite(particle.worldQuaternion.x)).toBe(true)
      expect(Math.abs(before[index]!.dot(particle.worldQuaternion))).toBeCloseTo(1, 5)
    }
    runtime.dispose()
  })

  it('uses scalar initial speed and the Bedrock coordinate basis for motion', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect({
      path: 'scalar-speed.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_initial_speed': 5,
            'minecraft:particle_motion_dynamic': { linear_acceleration: [0, 0, 0] },
            'minecraft:emitter_shape_point': { direction: [0, 1, 0] },
            'minecraft:particle_lifetime': { max_lifetime: 1 }
          }
        }
      }
    })

    runtime.advance(0.1)
    expect(instance.particles[0]!.worldPosition.y).toBeCloseTo(
      0.5 * BEDROCK_MODEL_UNITS_PER_BLOCK,
      5
    )
    expect(instance.particles[0]!.worldPosition.z).toBeCloseTo(0, 5)
    runtime.dispose()
  })

  it('keeps positive south Z in particle Molang variables and world queries', async () => {
    const queried: number[] = []
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      world: { getLight: position => (queried.push(position[2]), 1) }
    })
    const instance = await runtime.loadEffect({
      path: 'south-axis.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:emitter_shape_point': { offset: [0, 0, 2], direction: [0, 0, 1] },
            'minecraft:particle_initial_speed': 1,
            'minecraft:particle_motion_dynamic': { linear_acceleration: [0, 0, 0] },
            'minecraft:particle_lifetime': { max_lifetime: 1 },
            'minecraft:particle_appearance_lighting': {},
            'minecraft:particle_initialization': {
              per_update_expression:
                'variable.sample_z = variable.particle_position.z; variable.direction_z = variable.particle_direction.z'
            }
          }
        }
      }
    })

    runtime.advance(0.1)
    const particle = instance.particles[0]!
    const sampledPosition = particle.variables.particle_position as number[]
    const sampledDirection = particle.variables.particle_direction as number[]
    expect(particle.worldPosition.z).toBeGreaterThan(2)
    expect(sampledPosition[2]).toBeGreaterThan(2)
    expect(sampledDirection[2]).toBeGreaterThan(0)
    expect(queried.every(value => value >= 2)).toBe(true)
    runtime.dispose()
  })

  it('keeps per-particle Molang state and evaluates render properties every frame', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60, seed: 4 })
    const instance = await runtime.loadEffect({
      path: 'particle-context.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime': { max_lifetime: 2 },
            'minecraft:particle_initialization': {
              per_update_expression: 'variable.Persistent = variable.Persistent + 1'
            },
            'minecraft:particle_appearance_billboard': {
              size: ['1 + variable.ParticleAge', 1]
            },
            'minecraft:particle_appearance_tinting': {
              color: ['variable.ParticleRandom1', 0, 1, 1]
            }
          }
        }
      }
    })

    runtime.advance(0.25)
    const particle = instance.particles[0]!
    expect(particle.variables.persistent).toBeGreaterThan(0)
    expect(particle.size.x).toBeCloseTo(1.25 * BEDROCK_MODEL_UNITS_PER_BLOCK, 5)
    expect(particle.color.z).toBe(1)
    runtime.dispose()
  })

  it('isolates nested Molang assignments between pooled particles', async () => {
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      molang: { variable: { nested: { value: 0 } } }
    })
    const instance = await runtime.loadEffect({
      path: 'nested-context.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 2 },
            'minecraft:particle_lifetime': { max_lifetime: 2 },
            'minecraft:particle_initialization': {
              per_update_expression: 'variable.nested.value = variable.nested.value + 1'
            }
          }
        }
      }
    })

    runtime.advance(0.1)
    expect(
      instance.particles.map(particle => (particle.variables.nested as { value: number }).value)
    ).toEqual([6, 6])
    runtime.dispose()
  })

  it('keeps world-space particles fixed and local-space particles attached', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const attachment = new Group()
    attachment.position.x = 5
    const source = {
      particle_effect: {
        description: { basic_render_parameters: {} },
        components: {
          'minecraft:emitter_rate_instant': { num_particles: 1 },
          'minecraft:particle_lifetime': { max_lifetime: 2 }
        }
      }
    }
    const worldInstance = await runtime.loadEffect(
      { path: 'world.json', source },
      { attachment: { transform: attachment } }
    )
    const localInstance = await runtime.loadEffect(
      {
        path: 'local.json',
        source: {
          ...source,
          particle_effect: {
            ...source.particle_effect,
            components: {
              ...source.particle_effect.components,
              'minecraft:emitter_local_space': { position: true }
            }
          }
        }
      },
      { attachment: { transform: attachment } }
    )

    expect(worldInstance.particles[0]!.worldPosition.x).toBeCloseTo(5, 5)
    expect(localInstance.particles[0]!.worldPosition.x).toBeCloseTo(5, 5)
    attachment.position.x = 10
    runtime.setCamera(new PerspectiveCamera(70, 1, 0.1, 100))
    expect(worldInstance.particles[0]!.worldPosition.x).toBeCloseTo(5, 5)
    expect(localInstance.particles[0]!.worldPosition.x).toBeCloseTo(10, 5)
    runtime.dispose()
  })

  it('advances flipbooks per particle and stretches them over lifetime', async () => {
    const texture = textureSource(new Uint8Array(16 * 8 * 4), 16, 8)
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      assets: { resolveTexture: () => texture }
    })
    const instance = await runtime.loadEffect({
      path: 'flipbook.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'flipbook' } },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime': { max_lifetime: 1 },
            'minecraft:particle_appearance_billboard': {
              uv: {
                flipbook: {
                  base_UV: [0, 0],
                  size_UV: [8, 8],
                  step_UV: [8, 0],
                  max_frame: 2,
                  stretch_to_lifetime: true,
                  loop: false
                },
                texture_width: 16,
                texture_height: 8
              }
            }
          }
        }
      }
    })

    runtime.advance(0.6)
    const batch = instance.billboardBatch!
    const uv = batch.data
    expect(uv[13]).toBeCloseTo(0.5)
    expect(uv[15]).toBeCloseTo(0.5)
    runtime.dispose()
  })

  it('evaluates emitter age/lifetime and particle creation events', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60, seed: 7 })
    const instance = await runtime.loadEffect({
      path: 'event-ring.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_initialization': {
              creation_expression:
                'variable.o = 0; variable.p = 4; variable.d = 360; variable.deg = 0; variable.rad = 1'
            },
            'minecraft:emitter_rate_instant': { num_particles: 'variable.p' },
            'minecraft:emitter_lifetime_once': { active_time: 0.5 },
            'minecraft:emitter_shape_point': {
              offset: [
                '-math.sin(variable.deg)*variable.rad',
                0,
                '-math.cos(variable.deg)*variable.rad'
              ],
              direction: ['-math.sin(variable.deg)', 0, '-math.cos(variable.deg)']
            },
            'minecraft:particle_lifetime_expression': { max_lifetime: 'variable.emitter_lifetime' },
            'minecraft:particle_lifetime_events': { creation_event: ['pspawn'] },
            'minecraft:particle_appearance_billboard': { size: [1, 1] }
          },
          events: {
            pspawn: {
              expression:
                'variable.o = variable.o + 1; variable.deg = (variable.d/variable.p)*variable.o'
            }
          }
        }
      }
    })

    expect(instance.particles).toHaveLength(4)
    expect(instance.particles.map(particle => particle.worldPosition.x)).toEqual([
      expect.closeTo(-Math.sin(Math.PI / 2) * BEDROCK_MODEL_UNITS_PER_BLOCK, 5),
      expect.closeTo(-Math.sin(Math.PI) * BEDROCK_MODEL_UNITS_PER_BLOCK, 5),
      expect.closeTo(-Math.sin(Math.PI * 1.5) * BEDROCK_MODEL_UNITS_PER_BLOCK, 5),
      expect.closeTo(-Math.sin(Math.PI * 2) * BEDROCK_MODEL_UNITS_PER_BLOCK, 5)
    ])
    expect(instance.particles.every(particle => particle.lifetime === 0.5)).toBe(true)
    runtime.dispose()
  })

  it('evaluates particle lifetime before particle creation expressions', async () => {
    const runtime = new ParticleRuntime()
    const instance = await runtime.loadEffect({
      path: 'lifetime-order.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime_expression': { max_lifetime: 0.25 },
            'minecraft:particle_initialization': {
              creation_expression: 'variable.seen_lifetime = variable.particle_lifetime'
            },
            'minecraft:particle_appearance_billboard': { size: ['variable.seen_lifetime', 1] }
          }
        }
      }
    })

    expect(instance.particles[0]!.lifetime).toBeCloseTo(0.25, 5)
    expect(instance.particles[0]!.variables.seen_lifetime).toBeCloseTo(0.25, 5)
    expect(instance.particles[0]!.size.x).toBeCloseTo(0.25 * BEDROCK_MODEL_UNITS_PER_BLOCK, 5)
    runtime.dispose()
  })

  it('snapshots steady max_particles for the emitter loop', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect({
      path: 'loop-max.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_initialization': {
              creation_expression: 'variable.max = 1',
              per_update_expression: 'variable.max = 5'
            },
            'minecraft:emitter_rate_steady': { spawn_rate: 60, max_particles: 'variable.max' },
            'minecraft:emitter_lifetime_once': { active_time: 1 },
            'minecraft:particle_lifetime': { max_lifetime: 10 }
          }
        }
      }
    })

    runtime.advance(0.2)
    expect(instance.particles).toHaveLength(1)
    runtime.dispose()
  })

  it('re-evaluates dynamic atlas UV expressions every render frame', async () => {
    const texture = textureSource(new Uint8Array(16 * 8 * 4), 16, 8)
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      assets: { resolveTexture: () => texture }
    })
    const instance = await runtime.loadEffect({
      path: 'dynamic-uv.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'dynamic-uv' } },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime': { max_lifetime: 2 },
            'minecraft:particle_initialization': {
              creation_expression: 'variable.uv_x = 0',
              per_update_expression: 'variable.uv_x = variable.uv_x + 8'
            },
            'minecraft:particle_appearance_billboard': {
              uv: {
                uv: ['variable.uv_x', 0],
                uv_size: [8, 8],
                texture_width: 16,
                texture_height: 8
              }
            }
          }
        }
      }
    })

    const batch = instance.billboardBatch!
    expect(batch.data[13]).toBeCloseTo(0, 5)
    runtime.advance(1 / 60)
    expect(batch.data[13]).toBeCloseTo(0.5, 5)
    runtime.dispose()
  })

  it('uses swept collision normals and Bedrock collision event thresholds', async () => {
    const runtime = new ParticleRuntime({
      maxSubSteps: 60,
      world: {
        resolveCollision: (_from, to) =>
          to[1] < 0 ? { position: [0, 0, 0], normal: [0, 1, 0] } : null
      }
    })
    const instance = await runtime.loadEffect({
      path: 'swept-collision.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_initial_speed': [0, -1, 0],
            'minecraft:particle_motion_dynamic': { linear_acceleration: [0, 0, 0] },
            'minecraft:particle_motion_collision': {
              coefficient_of_restitution: 1,
              collision_event: [{ event: 'hit', min_speed: 0 }]
            },
            'minecraft:particle_lifetime': { max_lifetime: 2 }
          },
          events: { hit: { expression: 'variable.hit = 1' } }
        }
      }
    })

    runtime.advance(1 / 60)
    expect(instance.particles[0]!.worldPosition.y).toBeCloseTo(0, 5)
    expect(instance.particles[0]!.worldVelocity.y).toBeGreaterThan(0)
    expect(instance.particles[0]!.variables.hit).toBe(1)
    runtime.dispose()
  })

  it('drops old variables when a replacement reuses a particle slot', async () => {
    const runtime = new ParticleRuntime({ maxParticles: 1 })
    const instant = (components: Record<string, unknown>) => ({
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            ...components
          }
        }
      }
    })
    try {
      const instance = await runtime.loadEffect(
        instant({
          'minecraft:particle_initialization': { creation_expression: 'variable.old=3' }
        })
      )
      expect(instance.particles[0]!.variables.old).toBe(3)
      await instance.replace(
        instant({
          'minecraft:particle_appearance_billboard': { size: ['1+variable.old', 1] }
        })
      )
      expect(instance.particles[0]!.size.x).toBe(BEDROCK_MODEL_UNITS_PER_BLOCK)
    } finally {
      runtime.dispose()
    }
  })

  it('uses the emitter origin for creation scripts on reused slots', async () => {
    const runtime = new ParticleRuntime({ maxParticles: 1 })
    try {
      const instance = await runtime.loadEffect({
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_rate_manual': { max_particles: 1 },
              'minecraft:emitter_shape_point': { offset: [3, 0, 0] },
              'minecraft:particle_lifetime_expression': { max_lifetime: 0.1 },
              'minecraft:particle_initialization': {
                creation_expression: 'v.start=v.particle_position[0];'
              }
            }
          }
        }
      })
      instance.emit()
      expect(instance.particles[0]!.variables.start).toBe(0)
      instance.advance(0.25)
      expect(instance.particles).toHaveLength(0)
      instance.emit()
      expect(instance.particles[0]!.variables.start).toBe(0)
    } finally {
      runtime.dispose()
    }
  })

  it.each(['x', 'y'])('aligns the billboard %s axis with its custom direction', async axis => {
    const runtime = new ParticleRuntime()
    try {
      const instance = await runtime.loadEffect({
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:particle_appearance_billboard': {
                facing_camera_mode: 'direction_' + axis,
                direction: { mode: 'custom', custom_direction: [0, 0, 1] }
              }
            }
          }
        }
      })
      const q = instance.particles[0]!.worldQuaternion
      const facing = new Vector3(Number(axis === 'x'), Number(axis === 'y'), 0).applyQuaternion(q)
      expect(facing.z).toBeCloseTo(1)
      expect(q.length()).toBeCloseTo(1)
    } finally {
      runtime.dispose()
    }
  })

  it('queries blocks in world space alongside an emitter-relative kill plane', async () => {
    const transform = new Group()
    transform.position.x = 10 * BEDROCK_MODEL_UNITS_PER_BLOCK
    const runtime = new ParticleRuntime({
      world: { getBlock: position => (position[0] === 10 ? 'stone' : 'air') }
    })
    try {
      const instance = await runtime.loadEffect(
        {
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_rate_instant': { num_particles: 1 },
                'minecraft:particle_kill_plane': [0, 1, 0, 1],
                'minecraft:particle_expire_if_in_blocks': ['minecraft:stone']
              }
            }
          }
        },
        { attachment: { transform } }
      )
      expect(instance.particles).toHaveLength(1)
      instance.advance(0.1)
      expect(instance.particles).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })

  it('applies the event offset once to a local particle after contact', async () => {
    let first = true
    const runtime = new ParticleRuntime({
      world: {
        resolveCollision: () => {
          if (!first) return null
          first = false
          return { position: [5, 0, 0], normal: [0, 1, 0] }
        }
      }
    })
    try {
      const instance = await runtime.loadEffect(
        {
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_rate_instant': { num_particles: 1 },
                'minecraft:emitter_local_space': { position: true },
                'minecraft:particle_motion_collision': { enabled: true }
              }
            }
          }
        },
        { eventPosition: [5, 0, 0] }
      )
      instance.advance(0.1)
      expect(first).toBe(false)
      instance.advance(0.1)
      expect(instance.particles[0]!.worldPosition.x).toBe(5 * BEDROCK_MODEL_UNITS_PER_BLOCK)
    } finally {
      runtime.dispose()
    }
  })

  it.each([0.125, 0.25, 0.5])('rebounds off the top at block edges with radius %s', radius => {
    for (const x of [0.005, -0.875 * radius, -0.99 * radius]) {
      const hit = resolveFallbackCollision([x, 2, 0.5], [x, -2, 0.5], radius, point =>
        point.every(component => component >= 0 && component < 1)
      )
      expect(hit?.normal[1]).toBe(1)
    }
  })

  it.each([
    [0, 2.5, 0.15],
    [0.1, 2, 0.225]
  ])('keeps the slab normal on exact free samples with radius %s', (radius, y, step) => {
    const hit = resolveFallbackCollision(
      [0, y, 0],
      [5 * step, y - 20 * step, 0],
      radius,
      point => point[1] >= 0 && point[1] < 1
    )
    expect(hit?.normal[1]).toBe(1)
  })

  it('reuses sweep storage across a floor hit, a miss and a wall hit', () => {
    const scratch = new SweepScratch()
    const floor = resolveFallbackCollision([1, 1, 0], [1, -1, 0], 0.25, p => p[1] < 0, scratch)
    expect(floor?.normal).toEqual([0, 1, 0])
    expect(resolveFallbackCollision([1, 1, 0], [2, 2, 0], 0.25, p => p[1] < 0, scratch)).toBeNull()
    const wall = resolveFallbackCollision([1, 3, 0], [-1, 3, 0], 0.25, p => p[0] < 0, scratch)
    expect(wall).toBe(floor)
    expect(wall?.normal).toEqual([1, 0, 0])
    expect(wall?.position[1]).toBe(3)
  })

  it.each([0.25, 0.5])('rebounds from an initial radius %s overlap at a block edge', radius => {
    const hit = resolveFallbackCollision([0.005, 1.0625, 0.5], [0.005, -3, 0.5], radius, point =>
      point.every(component => component >= 0 && component < 1)
    )
    expect(hit?.normal[1]).toBe(1)
  })

  it.each([0, 0.05, 0.1])('keeps sloped surface normals for radius %s', radius => {
    const hit = resolveFallbackCollision(
      [0, 2, 0.5],
      [1, -2, 0.5],
      radius,
      point => point[1] < point[0]
    )
    expect(hit?.normal[0]).toBeCloseTo(-Math.SQRT1_2)
    expect(hit?.normal[1]).toBeCloseTo(Math.SQRT1_2)
  })

  it.each([0.25, 0.5])('rebounds away from shallow slopes with radius %s', radius => {
    const hit = resolveFallbackCollision(
      [0, 1.8, 0],
      [4, 0.8, 0],
      radius,
      point => point[1] < 0.5 * point[0]
    )
    expect(hit?.normal[0]).toBeLessThan(0)
  })

  it.each([0.125, 0.25, 0.5])(
    'keeps the sweep fallback for simultaneous contacts at radius %s',
    radius => {
      const hit = resolveFallbackCollision(
        [radius + 0.25, radius + 1, 0.5],
        [radius - 0.75, radius - 3, 0.5],
        radius,
        point => point[0] < 0 || point[1] < 0
      )
      expect(hit?.normal[0]).toBeCloseTo(1 / Math.sqrt(17))
      expect(hit?.normal[1]).toBeCloseTo(4 / Math.sqrt(17))
    }
  )

  it.each([0.125, 0.25, 0.5])(
    'checks adjacent extents at mirrored and offset corners for radius %s',
    r => {
      const mirrored = resolveFallbackCollision(
        [0.75 - r, 1 + r, 0.5],
        [1.75 - r, r - 3, 0.5],
        r,
        p => p[0] >= 1 || p[1] < 0
      )
      const offset = resolveFallbackCollision(
        [0.25, 1 + r, -0.109375],
        [-0.75, r - 3, -0.109375],
        r,
        p => p[1] < 0 || (p[0] < 0 && p[2] >= 0)
      )
      expect(mirrored?.normal[1]).toBeCloseTo(4 / Math.sqrt(17))
      expect(offset?.normal[0]).toBeCloseTo(1 / Math.sqrt(17))
    }
  )

  it('finds a thin slab when the center hits before an axial probe', () => {
    const hit = resolveFallbackCollision(
      [0, 2.0625, 0],
      [1, -1.9375, 0],
      0.5,
      point => point[1] >= 0.875 && point[1] < 1
    )
    expect(hit?.normal).toEqual([0, 1, 0])
  })

  it.each([0, 0.05, 0.1, 0.125, 0.25, 0.5])(
    'sweeps a fast particle of radius %s and lets it rebound from the slab',
    async radius => {
      const runtime = new ParticleRuntime({
        fixedStep: 0.2,
        maxSubSteps: 10,
        world: {
          // A one-block slab. The particle crosses it during one large step and
          // ends below it, so checking only the destination would miss contact.
          isSolid: position => position[1] >= 0 && position[1] < 1
        }
      })
      const instance = await runtime.loadEffect({
        path: 'fast-point-solid.json',
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:emitter_shape_point': { offset: [0, 2, 0] },
              'minecraft:particle_initial_speed': [5, -20, 0],
              'minecraft:particle_motion_dynamic': { linear_acceleration: [0, 0, 0] },
              'minecraft:particle_motion_collision': {
                coefficient_of_restitution: 1,
                collision_radius: radius,
                collision_drag: 0
              },
              'minecraft:particle_lifetime': { max_lifetime: 2 }
            }
          }
        }
      })

      runtime.advance(0.2)
      expect(instance.particles[0]!.worldPosition.y).toBeGreaterThan(0.9)
      expect(instance.particles[0]!.worldVelocity.y).toBeGreaterThan(0)
      expect(instance.particles[0]!.worldVelocity.x).toBeCloseTo(5 * BEDROCK_MODEL_UNITS_PER_BLOCK)
      runtime.advance(0.2)
      expect(instance.particles[0]!.worldPosition.y).toBeGreaterThan(
        4 * BEDROCK_MODEL_UNITS_PER_BLOCK
      )
      runtime.dispose()
    }
  )

  it('emits typed sound events without treating them as render effects', async () => {
    const onSoundEvent = vi.fn()
    const runtime = new ParticleRuntime({ onSoundEvent })
    await runtime.loadEffect({
      path: 'sound-event.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime_events': { creation_event: ['sound'] }
          },
          events: {
            sound: {
              sound_effect: { event_name: 'random.click', volume: 0.5, pitch: '1' }
            }
          }
        }
      }
    })

    expect(onSoundEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'sound',
        sound: 'random.click',
        volume: 0.5,
        pitch: 1,
        position: expect.any(Array)
      })
    )
    runtime.dispose()
  })

  it('updates emitter age for parametric particle motion', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect({
      path: 'emitter-age.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:emitter_lifetime_once': { active_time: 1 },
            'minecraft:emitter_local_space': { position: true },
            'minecraft:particle_lifetime': { max_lifetime: 2 },
            'minecraft:particle_motion_parametric': {
              relative_position: ['variable.emitter_age', 0, 0]
            },
            'minecraft:particle_appearance_billboard': { size: [1, 1] }
          }
        }
      }
    })

    runtime.advance(0.25)
    expect(instance.particles[0]!.worldPosition.x).toBeCloseTo(
      0.25 * BEDROCK_MODEL_UNITS_PER_BLOCK,
      5
    )
    runtime.dispose()
  })

  it('keeps custom direction billboards grounded when their velocity is zero', async () => {
    const runtime = new ParticleRuntime()
    const instance = await runtime.loadEffect({
      path: 'grounded.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_initial_speed': 0,
            'minecraft:particle_appearance_billboard': {
              size: [1, 1],
              facing_camera_mode: 'direction_z',
              direction: { mode: 'custom', custom_direction: [0, -1, 0] }
            }
          }
        }
      }
    })

    const normal = new Vector3(0, 0, 1).applyQuaternion(instance.particles[0]!.worldQuaternion)
    expect(normal.x).toBeCloseTo(0, 5)
    expect(normal.y).toBeCloseTo(-1, 5)
    expect(normal.z).toBeCloseTo(0, 5)
    runtime.dispose()
  })

  it('orients lookat and direction billboards using their authored modes', async () => {
    const runtime = new ParticleRuntime()
    const camera = new PerspectiveCamera(70, 1, 0.1, 100)
    camera.position.set(2, 1, 4)
    camera.lookAt(0, 0, 0)
    runtime.setCamera(camera)

    const lookat = await runtime.loadEffect({
      path: 'lookat.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_appearance_billboard': {
              facing_camera_mode: 'lookat_xyz',
              size: [1, 1]
            }
          }
        }
      }
    })
    const lookatNormal = new Vector3(0, 0, 1)
      .applyQuaternion(lookat.particles[0]!.worldQuaternion)
      .normalize()
    expect(lookatNormal.dot(camera.position.clone().normalize())).toBeCloseTo(1, 5)
    camera.position.set(-2, 3, 1)
    camera.lookAt(0, 0, 0)
    runtime.setCamera(camera)
    const movedLookatNormal = new Vector3(0, 0, 1)
      .applyQuaternion(lookat.particles[0]!.worldQuaternion)
      .normalize()
    expect(movedLookatNormal.dot(camera.position.clone().normalize())).toBeCloseTo(1, 5)

    const direction = await runtime.loadEffect({
      path: 'direction.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_initial_speed': 1,
            'minecraft:emitter_shape_point': { direction: [0, 0, 1] },
            'minecraft:particle_appearance_billboard': {
              facing_camera_mode: 'direction_z',
              size: [1, 1]
            }
          }
        }
      }
    })
    const directionNormal = new Vector3(0, 0, 1)
      .applyQuaternion(direction.particles[0]!.worldQuaternion)
      .normalize()
    expect(directionNormal).toEqual(new Vector3(0, 0, 1))
    runtime.dispose()
  })

  it('keeps the particle texture basis right-handed for every cardinal direction', async () => {
    const runtime = new ParticleRuntime()
    const directions = [
      ['east', [1, 0, 0]],
      ['west', [-1, 0, 0]],
      ['up', [0, 1, 0]],
      ['down', [0, -1, 0]],
      ['south', [0, 0, 1]],
      ['north', [0, 0, -1]]
    ] as const

    for (const [name, direction] of directions) {
      const instance = await runtime.loadEffect({
        path: `${name}.json`,
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:particle_appearance_billboard': {
                facing_camera_mode: 'direction_z',
                direction: { mode: 'custom', custom_direction: direction },
                size: [1, 1]
              }
            }
          }
        }
      })
      const quaternion = instance.particles[0]!.worldQuaternion
      const normal = new Vector3(0, 0, 1).applyQuaternion(quaternion).normalize()
      const textureRight = new Vector3(1, 0, 0).applyQuaternion(quaternion).normalize()
      const textureUp = new Vector3(0, 1, 0).applyQuaternion(quaternion).normalize()
      const expectedNormal = new Vector3(...direction)

      expect(normal.x, `${name} normal x`).toBeCloseTo(expectedNormal.x, 5)
      expect(normal.y, `${name} normal y`).toBeCloseTo(expectedNormal.y, 5)
      expect(normal.z, `${name} normal z`).toBeCloseTo(expectedNormal.z, 5)
      expect(
        textureRight.clone().cross(textureUp).dot(normal),
        `${name} texture handedness`
      ).toBeCloseTo(1, 5)
    }
    runtime.dispose()
  })

  it('reactivates expression emitters and does not confuse inactive with expired', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect({
      path: 'activation.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_initialization': {
              creation_expression: 'variable.enabled = 0',
              per_update_expression: 'variable.enabled = variable.emitter_age >= 0.1'
            },
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:emitter_lifetime_expression': { activation_expression: 'variable.enabled' },
            'minecraft:particle_lifetime': { max_lifetime: 1 }
          }
        }
      }
    })

    runtime.advance(0.05)
    expect(instance.particles).toHaveLength(0)
    expect(instance.active).toBe(true)
    runtime.advance(0.1)
    expect(instance.particles).toHaveLength(1)
    runtime.dispose()
  })

  it('honors looping sleep time and exposes manual-rate emission', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.1, maxSubSteps: 60 })
    const looping = await runtime.loadEffect({
      path: 'sleep.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_steady': { spawn_rate: 60, max_particles: 50 },
            'minecraft:emitter_lifetime_looping': { active_time: 0.1, sleep_time: 0.2 },
            'minecraft:particle_lifetime': { max_lifetime: 1 }
          }
        }
      }
    })
    runtime.advance(0.15)
    const emittedBeforeSleep = looping.particles.length
    runtime.advance(0.1)
    expect(looping.particles.length).toBe(emittedBeforeSleep)

    const capped = await runtime.loadEffect({
      path: 'steady-cap.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_steady': { spawn_rate: 10, max_particles: 1 },
            'minecraft:particle_lifetime': { max_lifetime: 0.15 }
          }
        }
      }
    })
    runtime.advanceEffectTo(capped, 0.11)
    expect(capped.particles).toHaveLength(1)
    runtime.advanceEffectTo(capped, 0.05)
    expect(capped.particles).toHaveLength(0)
    runtime.advanceEffectTo(capped, 0.09)
    expect(capped.particles).toHaveLength(0)
    runtime.advanceEffectTo(capped, 0.02)
    expect(capped.particles).toHaveLength(1)

    const manual = await runtime.loadEffect({
      path: 'manual.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_manual': { max_particles: 3 },
            'minecraft:particle_lifetime': { max_lifetime: 1 }
          }
        }
      }
    })
    expect(manual.particles).toHaveLength(0)
    manual.emit(10)
    expect(manual.particles).toHaveLength(3)

    const dynamicManual = await runtime.loadEffect({
      path: 'dynamic-manual.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_initialization': {
              creation_expression: 'variable.max = 1',
              per_update_expression: 'variable.max = 2'
            },
            'minecraft:emitter_rate_manual': { max_particles: 'variable.max' },
            'minecraft:particle_lifetime': { max_lifetime: 1 }
          }
        }
      }
    })
    runtime.advance(0.1)
    dynamicManual.emit(2)
    expect(dynamicManual.particles).toHaveLength(2)
    runtime.dispose()
  })

  it('streams uniform bursts directly until an inspector takes the interleaved array', async () => {
    const texture = textureSource(new Uint8Array([255, 255, 255, 255]), 1, 1)
    const runtime = new ParticleRuntime({
      assets: { resolveTexture: () => texture },
      maxParticles: 100,
      maxSubSteps: 60
    })
    const instance = await runtime.loadEffect({
      path: 'pooled-visibility.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'textures/particle/atlas' } },
          components: {
            'minecraft:emitter_rate_manual': { max_particles: 100 },
            'minecraft:particle_lifetime': { max_lifetime: 0.1 }
          }
        }
      }
    })
    const batch = instance.billboardBatch!

    instance.emit(50)
    expect(batch.count).toBe(50)
    expect(batch.centersOnly).toBe(true)
    const src = batch.stream
    expect(src.length).toBe(14 + 3 * batch.capacity)
    const makeBounds = () => ({
      min: { x: Infinity, y: Infinity, z: Infinity },
      max: { x: -Infinity, y: -Infinity, z: -Infinity }
    })
    const direct = makeBounds(),
      expanded = makeBounds()
    expandBillboardBounds(direct, src, batch.count, batch.centersOnly)
    expect(batch.centersOnly).toBe(true)
    const data = batch.data
    expandBillboardBounds(expanded, data, batch.count)
    expect(direct).toEqual(expanded)
    for (let i = 0; i < 50; i++) {
      expect(data.slice(i * 17, i * 17 + 3)).toEqual(src.slice(14 + 3 * i, 17 + 3 * i))
      expect(data.slice(i * 17 + 3, i * 17 + 17)).toEqual(src.slice(0, 14))
    }
    data[3] = 12345
    instance.emit(1)
    expect(batch.stream).toBe(data)
    expect(data[3]).not.toBe(12345)
    runtime.dispose()
  })

  it('preserves signed zero in otherwise uniform billboard attributes', async () => {
    const runtime = new ParticleRuntime()
    const instance = await runtime.loadEffect({
      path: 'signed-zero.json',
      source: {
        particle_effect: {
          components: { 'minecraft:emitter_rate_manual': { max_particles: 32 } }
        }
      }
    })
    instance.emit(32)
    const batch = instance.billboardBatch!
    expect(batch.centersOnly).toBe(true)
    for (const name of ['size', 'color', 'worldQuaternion'] as const) {
      for (const particle of instance.particles) particle[name].x = 0
      instance.particles[15]![name].x = -0
      instance.emit(0)
      expect(batch.centersOnly).toBe(false)
      const lane = { size: 7, color: 9, worldQuaternion: 3 }[name]
      expect(batch.stream[15 * 17 + lane]).toBe(-0)
      instance.particles[15]![name].x = 0
      instance.emit(0)
      expect(batch.centersOnly).toBe(true)
    }
    for (const particle of instance.particles) particle.color.x = NaN
    instance.emit(0)
    expect(batch.centersOnly).toBe(false)
    runtime.dispose()
  })

  it('hides released pooled instances before reusing their arena slot', async () => {
    const texture = textureSource(new Uint8Array([255, 255, 255, 255]), 1, 1)
    const runtime = new ParticleRuntime({
      assets: { resolveTexture: () => texture },
      maxParticles: 1,
      maxSubSteps: 60
    })
    const instance = await runtime.loadEffect({
      path: 'pooled-visibility.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'textures/particle/atlas' } },
          components: {
            'minecraft:emitter_rate_manual': { max_particles: 1 },
            'minecraft:particle_lifetime': { max_lifetime: 0.1 }
          }
        }
      }
    })
    const batch = instance.billboardBatch!

    instance.emit(1)
    expect(instance.particles).toHaveLength(1)
    expect(batch.count).toBe(1)

    instance.stop(true)
    expect(instance.particles).toHaveLength(0)
    expect(batch.count).toBe(0)
    await instance.play(false)
    instance.emit(1)
    expect(batch.count).toBe(1)

    runtime.advance(0.2)
    expect(instance.particles).toHaveLength(0)
    expect(batch.count).toBe(0)

    instance.emit(1)
    expect(instance.particles).toHaveLength(1)
    expect(batch.count).toBe(1)
    runtime.dispose()
  })

  it('seeds emitter random variables and passes particle context to nested events', async () => {
    const onEffectEvent = vi.fn()
    const runtime = new ParticleRuntime({ seed: 8, onEffectEvent })
    await runtime.loadEffect({
      path: 'child.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_manual': { max_particles: 4 },
            'minecraft:particle_lifetime': { max_lifetime: 1 }
          }
        }
      }
    })
    const parent = await runtime.loadEffect({
      path: 'nested.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime_events': { creation_event: ['root'] },
            'minecraft:particle_appearance_billboard': { size: ['1 + variable.sequence', 1] }
          },
          events: {
            root: {
              sequence: [
                { expression: 'variable.sequence = 2' },
                {
                  particle_effect: {
                    effect: 'child.json',
                    type: 'particle_with_velocity',
                    pre_effect_expression: 'variable.child_marker = 7'
                  }
                }
              ]
            }
          }
        }
      }
    })

    expect(parent.particles[0]!.size.x).toBeCloseTo(3 * BEDROCK_MODEL_UNITS_PER_BLOCK, 5)
    expect(parent.particles[0]!.variables.child_marker).toBeUndefined()
    expect(parent.particles[0]!.variables.emitter_random_1).toBeGreaterThanOrEqual(0)
    expect(parent.particles[0]!.variables.emitter_random_1).toBeLessThanOrEqual(1)
    expect(onEffectEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        effect: 'child.json',
        type: 'particle_with_velocity',
        preEffectExpression: 'variable.child_marker = 7',
        position: expect.any(Array),
        velocity: expect.any(Array)
      })
    )
    runtime.dispose()
  })

  it('does not copy particle-local creation assignments into the emitter scope', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect({
      path: 'particle-scope.json',
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 2 },
            'minecraft:particle_lifetime': { max_lifetime: 1 },
            'minecraft:particle_initialization': {
              creation_expression: 'variable.local = variable.local + 1'
            },
            'minecraft:particle_lifetime_events': { creation_event: ['mark'] },
            'minecraft:particle_appearance_billboard': { size: ['variable.local', 1] }
          },
          events: {
            mark: { expression: 'variable.event_seen = 1' }
          }
        }
      }
    })

    expect(instance.particles.map(particle => particle.size.x)).toEqual([
      BEDROCK_MODEL_UNITS_PER_BLOCK,
      BEDROCK_MODEL_UNITS_PER_BLOCK
    ])
    runtime.dispose()
  })

  it('keeps lifetime-triggered child effects hidden until their texture is ready', async () => {
    let resolveChildTexture!: (texture: ReturnType<typeof textureSource>) => void
    let childTextureRequested!: () => void
    const childTextureRequest = new Promise<void>(resolve => {
      childTextureRequested = resolve
    })
    const pendingChildTexture = new Promise<ReturnType<typeof textureSource>>(resolve => {
      resolveChildTexture = resolve
    })
    const readyTexture = textureSource(new Uint8Array([255, 255, 255, 255]), 1, 1)
    const runtime = new ParticleRuntime({
      assets: {
        resolveTexture: (_reference, sourcePath) => {
          if (sourcePath === 'child.json') {
            childTextureRequested()
            return pendingChildTexture
          }
          return readyTexture
        }
      }
    })
    const childDocument = {
      path: 'child.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'child-atlas' } },
          components: { 'minecraft:emitter_rate_instant': { num_particles: 1 } }
        }
      }
    }
    const registration = runtime.attachEffect(
      { path: 'child.json', autoStart: false },
      childDocument
    )
    runtime.removeEffect(registration)

    await runtime.loadEffect({
      path: 'parent.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'parent-atlas' } },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime_events': { creation_event: ['spawn_child'] }
          },
          events: {
            spawn_child: {
              particle_effect: { effect: 'child.json', type: 'particle' }
            }
          }
        }
      }
    })
    await childTextureRequest
    const child = [...runtime.effects].find(effect => effect.path === 'child.json')
    expect(child!.billboardBatch).toBeNull()
    expect(child!.visible).toBe(false)

    const texture = textureSource(new Uint8Array([0, 255, 0, 255]), 1, 1)
    resolveChildTexture(texture)
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(child!.billboardBatch).not.toBeNull()
    expect(child!.visible).toBe(true)
    expect(child!.billboardBatch!.count).toBe(1)
    runtime.dispose()
  })

  it('fires particle timelines and evaluates Bedrock curve types', async () => {
    const timelineRuntime = new ParticleRuntime({ maxSubSteps: 60 })
    const timeline = await timelineRuntime.loadEffect({
      path: 'timeline.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime': { max_lifetime: 1 },
            'minecraft:particle_lifetime_events': { timeline: { '0.1': 'grow' } },
            'minecraft:particle_appearance_billboard': { size: ['1 + variable.grow', 1] }
          },
          events: { grow: { expression: 'variable.grow = 2' } }
        }
      }
    })
    timelineRuntime.advance(0.2)
    expect(timeline.particles[0]!.size.x).toBeCloseTo(3 * BEDROCK_MODEL_UNITS_PER_BLOCK, 5)
    timelineRuntime.dispose()

    const curves: Array<[string, unknown, number]> = [
      ['linear', [0, 2], 1],
      ['bezier', [0, 0, 2, 2], 1],
      ['catmull_rom', [0, 0, 2, 2], 1],
      ['bezier_chain', { '0': { value: 0, slope: 0 }, '1': { value: 2, slope: 0 } }, 1]
    ]
    for (const [type, nodes, expected] of curves) {
      const runtime = new ParticleRuntime({ maxSubSteps: 60 })
      const instance = await runtime.loadEffect({
        path: `curve-${type}.json`,
        source: {
          particle_effect: {
            description: { basic_render_parameters: {} },
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:particle_lifetime': { max_lifetime: 1 },
              'minecraft:particle_appearance_billboard': { size: ['variable.curved', 1] }
            },
            curves: {
              'variable.curved': { type, nodes }
            }
          }
        }
      })
      runtime.advance(0.5)
      expect(instance.particles[0]!.size.x).toBeCloseTo(expected * BEDROCK_MODEL_UNITS_PER_BLOCK, 5)
      runtime.dispose()
    }

    // A curve may shadow a slotted built-in; render expressions see the curve.
    const shadowRuntime = new ParticleRuntime({ maxSubSteps: 60 })
    const shadow = await shadowRuntime.loadEffect({
      path: 'curve-shadow.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime': { max_lifetime: 1 },
            'minecraft:particle_appearance_billboard': {
              size: ['variable.particle_random_1', 1]
            }
          },
          curves: {
            'variable.particle_random_1': { type: 'linear', nodes: [3, 3] }
          }
        }
      }
    })
    shadowRuntime.advance(0.5)
    expect(shadow.particles[0]!.size.x).toBeCloseTo(3 * BEDROCK_MODEL_UNITS_PER_BLOCK, 5)
    shadowRuntime.dispose()
  })

  it('uses alpha-tested Bedrock materials and removes completed effects', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const instance = await runtime.loadEffect({
      path: 'alpha.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { material: 'particles_alpha' } },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:emitter_lifetime_once': { active_time: 0.1 },
            'minecraft:particle_lifetime': { max_lifetime: 0.1 }
          }
        }
      }
    })
    expect(instance.billboardBatch!.mode).toBe('alpha')
    runtime.dispose()
  })

  it('reports missing textures separately from decode failures and emits phase profiles', async () => {
    const missingRuntime = new ParticleRuntime({
      assets: { resolveTexture: () => null }
    })
    const missing = await missingRuntime.loadEffect({
      path: 'missing-texture.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'textures/particle/missing' } },
          components: { 'minecraft:emitter_rate_instant': { num_particles: 1 } }
        }
      }
    })
    expect(missing.textureStatus).toMatchObject({ state: 'fallback', missing: true })
    expect(missing.diagnostics.some(entry => entry.code === 'texture-missing')).toBe(true)
    expect(missing.billboardBatch).not.toBeNull()
    expect(missing.visible).toBe(true)
    missingRuntime.dispose()

    const samples: Array<Record<string, unknown>> = []
    const decodeRuntime = new ParticleRuntime({
      onProfile: sample => samples.push(sample),
      assets: {
        resolveTexture: () => ({
          resolvedPath: 'textures/particle/invalid.png',
          bytes: new Uint8Array([1, 2, 3])
        })
      }
    })
    const decode = await decodeRuntime.loadEffect({
      path: 'decode-texture.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'textures/particle/invalid' } },
          components: { 'minecraft:emitter_rate_instant': { num_particles: 1 } }
        }
      }
    })
    expect(decode.textureStatus).toMatchObject({ state: 'fallback', missing: false })
    expect(decode.textureStatus.resolvedPath).toBe('textures/particle/invalid.png')
    expect(decode.diagnostics.some(entry => entry.code === 'texture-decode-failed')).toBe(true)
    decodeRuntime.advance(1 / 60)
    const profile = samples.at(-1)
    expect(profile).toEqual(
      expect.objectContaining({
        activeParticles: expect.any(Number),
        spawnMs: expect.any(Number),
        expressionPhaseMs: expect.any(Number),
        simulationMs: expect.any(Number),
        batchMs: expect.any(Number),
        spawnedParticles: expect.any(Number),
        arenaCapacity: expect.any(Number),
        arenaGrowths: expect.any(Number),
        arenaPoolMisses: expect.any(Number),
        molangEvaluations: expect.any(Number),
        staticMolangEvaluations: expect.any(Number),
        dynamicMolangEvaluations: expect.any(Number),
        variableScopeCopies: expect.any(Number),
        renderPreparationMs: expect.any(Number)
      })
    )
    decodeRuntime.dispose()
  })

  it('preallocates and reuses the generic synchronous burst arena', async () => {
    const samples: Array<Record<string, unknown>> = []
    const runtime = new ParticleRuntime({
      maxParticles: 1000,
      onProfile: sample => samples.push(sample),
      assets: { resolveTexture: () => null }
    })
    const instance = await runtime.loadEffect({
      path: 'arena-reuse.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 500 },
            'minecraft:emitter_lifetime_once': { active_time: 2 },
            'minecraft:particle_lifetime': { max_lifetime: 10 }
          }
        }
      }
    })
    const cold = samples.at(-1)!
    expect(cold.spawnedParticles).toBe(500)
    expect(cold.arenaGrowths).toBe(0)
    expect(cold.arenaPoolMisses).toBe(0)
    await instance.reset()
    const warm = samples.at(-1)!
    expect(warm.spawnedParticles).toBe(500)
    expect(warm.arenaGrowths).toBe(0)
    expect(warm.arenaPoolMisses).toBe(0)
    runtime.dispose()
  })

  it('compiles document expressions before the first simulation step', async () => {
    const compile = vi.spyOn(Molang.prototype, 'compile')
    const runtime = new ParticleRuntime({ assets: { resolveTexture: () => null } })
    const instance = await runtime.loadEffect({
      path: 'precompiled.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 2 },
            'minecraft:particle_lifetime_expression': { max_lifetime: 'math.random(0.5, 1)' },
            'minecraft:particle_initial_speed': 'math.random(1, 2)',
            'minecraft:particle_appearance_billboard': {
              size: [
                '0.25 + variable.particle_random_1 * 0.1',
                'variable.particle_age / variable.particle_lifetime'
              ]
            }
          }
        }
      }
    })
    const compiledDuringLoad = compile.mock.calls.length
    expect(compiledDuringLoad).toBeGreaterThan(0)
    runtime.advance(1 / 60)
    expect(compile.mock.calls.length).toBe(compiledDuringLoad)
    expect(instance.particles.length).toBeGreaterThan(0)
    compile.mockRestore()
    runtime.dispose()
  })

  it('shares compiled document programs between instances', async () => {
    const compile = vi.spyOn(Molang.prototype, 'compile')
    const source = {
      particle_effect: {
        description: { basic_render_parameters: {} },
        components: {
          'minecraft:emitter_rate_instant': { num_particles: 1 },
          'minecraft:particle_initial_speed': 'math.random(0.25, 0.75)',
          'minecraft:particle_appearance_billboard': {
            size: ['variable.particle_random_1 + 1', '1']
          }
        }
      }
    }
    const firstRuntime = new ParticleRuntime({ assets: { resolveTexture: () => null } })
    await firstRuntime.loadEffect({ path: 'shared-first.json', source })
    const firstCompileCount = compile.mock.calls.length
    const secondRuntime = new ParticleRuntime({ assets: { resolveTexture: () => null } })
    await secondRuntime.loadEffect({ path: 'shared-second.json', source })
    expect(firstCompileCount).toBeGreaterThan(0)
    expect(compile.mock.calls.length).toBe(firstCompileCount)
    firstRuntime.dispose()
    secondRuntime.dispose()
    compile.mockRestore()
  })

  it('rebuilds static values and dependency flags when a document is replaced', async () => {
    const runtime = new ParticleRuntime({ assets: { resolveTexture: () => null } })
    const instance = await runtime.loadEffect({
      path: 'replace-source.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_appearance_tinting': {
              color: { interpolant: 0, gradient: { '0': '#ffff0000', '1': '#ffff0000' } }
            }
          }
        }
      }
    })
    expect(instance.particles).toHaveLength(1)
    expect(instance.particles[0]!.color.x).toBeGreaterThan(instance.particles[0]!.color.z)

    await instance.replace(
      {
        path: 'replace-source.json',
        source: {
          particle_effect: {
            description: { basic_render_parameters: {} },
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 3 },
              'minecraft:particle_appearance_tinting': {
                color: { interpolant: 0, gradient: { '0': '#ff0000ff', '1': '#ff0000ff' } }
              }
            }
          }
        }
      },
      false
    )
    expect(instance.particles).toHaveLength(3)
    expect(instance.particles[0]!.color.z).toBeGreaterThan(instance.particles[0]!.color.x)
    runtime.dispose()
  })

  function stubBrowserImage() {
    const listeners = new Map<string, (event?: unknown) => void>()
    const image = {
      width: 1,
      height: 1,
      complete: false,
      addEventListener: (type: string, listener: (event?: unknown) => void) =>
        listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
      set src(_value: string) {
        image.complete = true
        queueMicrotask(() => listeners.get('load')?.call(image))
      }
    }
    vi.stubGlobal('Image', function Image() {
      return image
    })
  }

  it('waits for a browser image URL before replacing the fallback texture', async () => {
    stubBrowserImage()
    const release = vi.fn()
    try {
      const runtime = new ParticleRuntime({
        assets: {
          resolveTexture: () => ({
            url: 'blob:valid-png',
            resolvedPath: 'textures/particle/atlas.png',
            release
          })
        }
      })
      const instance = await runtime.loadEffect({
        path: 'browser-texture.json',
        source: {
          particle_effect: {
            description: { basic_render_parameters: { texture: 'textures/particle/atlas' } },
            components: { 'minecraft:emitter_rate_instant': { num_particles: 1 } }
          }
        }
      })
      expect(instance.textureStatus).toMatchObject({
        state: 'ready',
        resolvedPath: 'textures/particle/atlas.png',
        width: 1,
        height: 1
      })
      expect(release).toHaveBeenCalledOnce()
      runtime.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  function attachStoppedAtlas(runtime: ParticleRuntime, path: string) {
    return runtime.attachEffect(
      { path, autoStart: false },
      {
        path,
        source: {
          particle_effect: {
            description: { basic_render_parameters: { texture: 'textures/particle/atlas' } },
            components: { 'minecraft:emitter_rate_instant': { num_particles: 1 } }
          }
        }
      }
    )
  }

  it('keeps the particle batch hidden until the texture is ready', async () => {
    let resolveTexture!: (texture: ReturnType<typeof textureSource>) => void
    const pendingTexture = new Promise<ReturnType<typeof textureSource>>(resolve => {
      resolveTexture = resolve
    })
    const runtime = new ParticleRuntime({
      assets: { resolveTexture: () => pendingTexture }
    })
    const instance = attachStoppedAtlas(runtime, 'texture-gate.json')
    const pendingPlay = instance.play()
    expect(instance.billboardBatch).toBeNull()
    expect(instance.visible).toBe(false)

    const texture = textureSource(new Uint8Array([255, 255, 255, 255]), 1, 1)
    resolveTexture(texture)
    await pendingPlay
    expect(instance.billboardBatch!.count).toBeGreaterThan(0)
    runtime.dispose()
  })

  it('commits the fallback only for a confirmed resolver miss', async () => {
    const resolveTexture = vi.fn(() => null)
    const runtime = new ParticleRuntime({ assets: { resolveTexture } })
    const instance = attachStoppedAtlas(runtime, 'confirmed-missing-texture.json')

    await instance.play()
    expect(resolveTexture).toHaveBeenCalledOnce()
    expect(instance.textureStatus.state).toBe('fallback')
    expect(instance.billboardBatch).not.toBeNull()
    expect(instance.visible).toBe(true)
    runtime.dispose()
  })

  function incompleteTexture() {
    const listeners = new Map<string, () => void>()
    const image = {
      width: 0,
      height: 0,
      complete: false,
      addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type)
    }
    const sourceTexture = { image }
    return { listeners, image, sourceTexture }
  }

  it('waits for a Texture source image to finish decoding before creating a batch', async () => {
    const { listeners, image, sourceTexture } = incompleteTexture()
    const runtime = new ParticleRuntime({ assets: { resolveTexture: () => sourceTexture } })
    const instance = attachStoppedAtlas(runtime, 'incomplete-texture.json')

    const play = instance.play()
    expect(instance.billboardBatch).toBeNull()
    expect(instance.visible).toBe(false)
    await Promise.resolve()
    image.width = 1
    image.height = 1
    image.complete = true
    listeners.get('load')?.()
    await play
    expect(instance.textureStatus.state).toBe('ready')
    expect(instance.billboardBatch).not.toBeNull()
    expect(instance.visible).toBe(true)
    runtime.dispose()
  })

  it('shows the fallback only after an incomplete Texture source reports an error', async () => {
    const { listeners, sourceTexture } = incompleteTexture()
    const runtime = new ParticleRuntime({ assets: { resolveTexture: () => sourceTexture } })
    const instance = attachStoppedAtlas(runtime, 'decode-error-texture.json')

    const play = instance.play()
    expect(instance.billboardBatch).toBeNull()
    await Promise.resolve()
    listeners.get('error')?.()
    await play
    expect(instance.textureStatus.state).toBe('fallback')
    expect(instance.diagnostics.some(entry => entry.code === 'texture-decode-failed')).toBe(true)
    expect(instance.billboardBatch).not.toBeNull()
    expect(instance.visible).toBe(true)
    runtime.dispose()
  })

  it('keeps the batch hidden while a shared browser asset decode gate is pending', async () => {
    let resolveReady!: () => void
    const ready = new Promise<void>(resolve => {
      resolveReady = resolve
    })
    stubBrowserImage()
    try {
      const runtime = new ParticleRuntime({
        assets: {
          resolveTexture: () => ({
            url: 'blob:pending-decode',
            resolvedPath: 'textures/particle/atlas.png',
            ready
          })
        }
      })
      const instance = attachStoppedAtlas(runtime, 'decode-gate.json')
      const pendingPlay = instance.play()
      expect(instance.billboardBatch).toBeNull()
      expect(instance.visible).toBe(false)
      resolveReady()
      await pendingPlay
      expect(instance.billboardBatch!.count).toBeGreaterThan(0)
      runtime.dispose()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps a ready texture visible while a replacement texture is loading', async () => {
    let first = true
    let resolveNext!: (texture: ReturnType<typeof textureSource>) => void
    const pending = new Promise<ReturnType<typeof textureSource>>(resolve => {
      resolveNext = resolve
    })
    const initial = textureSource(new Uint8Array([255, 255, 255, 255]), 1, 1)
    const runtime = new ParticleRuntime({
      assets: {
        resolveTexture: () => {
          if (first) {
            first = false
            return initial
          }
          return pending
        }
      }
    })
    const instance = await runtime.loadEffect({
      path: 'texture-reload.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'textures/particle/atlas' } },
          components: { 'minecraft:emitter_rate_instant': { num_particles: 1 } }
        }
      }
    })
    const batch = instance.billboardBatch!
    const stableTexture = batch.texture
    instance.hidden = true
    const reload = instance.updateTexture()
    const replacement = textureSource(new Uint8Array([0, 255, 0, 255]), 1, 1)
    resolveNext(replacement)
    await reload
    const nextBatch = instance.billboardBatch!
    const nextTexture = nextBatch.texture
    expect(nextBatch).not.toBe(batch)
    expect(nextTexture).not.toBe(stableTexture)
    expect(batch.texture).toBe(stableTexture)
    expect(nextTexture).toBe(replacement.image)
    expect(instance.visible).toBe(false)
    instance.hidden = false
    expect(instance.visible).toBe(true)
    runtime.dispose()
  })

  it('reuses the current batch during a particle source reload with the same texture', async () => {
    let resolveCalls = 0
    const initial = textureSource(new Uint8Array([255, 255, 255, 255]), 1, 1)
    const runtime = new ParticleRuntime({
      assets: {
        resolveTexture: () => {
          resolveCalls++
          return initial
        }
      }
    })
    const source = (size: number) => ({
      path: 'preview-reload.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'textures/particle/atlas' } },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: size },
            'minecraft:particle_lifetime': { max_lifetime: 1 }
          }
        }
      }
    })
    const instance = await runtime.loadEffect(source(1))
    const batch = instance.billboardBatch!
    expect(resolveCalls).toBe(1)

    const reload = runtime.particleUpdated({
      path: 'preview-reload.json',
      kind: 'particle',
      revision: 1,
      content: source(2)
    })
    await reload
    expect(instance.visible).toBe(true)
    expect(instance.billboardBatch).not.toBeNull()
    expect(instance.billboardBatch).toBe(batch)
    expect(instance.billboardBatch!.count).toBe(2)
    expect(resolveCalls).toBe(1)
    expect(instance.textureStatus.state).toBe('ready')
    runtime.dispose()
  })

  it('does not expose a stale texture when a newer play supersedes a pending load', async () => {
    let resolveFirst!: (texture: ReturnType<typeof textureSource>) => void
    let resolveSecond!: (texture: ReturnType<typeof textureSource>) => void
    let calls = 0
    const firstLoad = new Promise<ReturnType<typeof textureSource>>(resolve => {
      resolveFirst = resolve
    })
    const secondLoad = new Promise<ReturnType<typeof textureSource>>(resolve => {
      resolveSecond = resolve
    })
    const runtime = new ParticleRuntime({
      assets: {
        resolveTexture: () => {
          calls++
          return calls === 1 ? firstLoad : secondLoad
        }
      }
    })
    const instance = attachStoppedAtlas(runtime, 'stale-play.json')

    const firstPlay = instance.play()
    const secondPlay = instance.play()
    expect(instance.billboardBatch).toBeNull()

    const staleTexture = textureSource(new Uint8Array([255, 0, 0, 255]), 1, 1)
    resolveFirst(staleTexture)
    await firstPlay
    expect(instance.billboardBatch).toBeNull()

    const currentTexture = textureSource(new Uint8Array([0, 255, 0, 255]), 1, 1)
    resolveSecond(currentTexture)
    await secondPlay
    expect(instance.billboardBatch).not.toBeNull()
    expect(instance.textureStatus.state).toBe('ready')
    runtime.dispose()
  })

  function textureRace() {
    let calls = 0
    let resolveOld!: (texture: ReturnType<typeof textureSource>) => void
    let resolveNew!: (texture: ReturnType<typeof textureSource>) => void
    const oldLoad = new Promise<ReturnType<typeof textureSource>>(resolve => {
      resolveOld = resolve
    })
    const newLoad = new Promise<ReturnType<typeof textureSource>>(resolve => {
      resolveNew = resolve
    })
    const initial = textureSource(new Uint8Array([255, 255, 255, 255]), 1, 1)
    const runtime = new ParticleRuntime({
      assets: {
        resolveTexture: () => {
          calls++
          return calls === 1 ? initial : calls === 2 ? oldLoad : newLoad
        }
      }
    })
    return { runtime, resolveOld, resolveNew }
  }

  it('does not let an older source replacement publish after a newer replacement', async () => {
    const { runtime, resolveOld, resolveNew } = textureRace()
    const source = (texture: string) => ({
      path: 'replace-race.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture } },
          components: { 'minecraft:emitter_rate_instant': { num_particles: 1 } }
        }
      }
    })
    const instance = await runtime.loadEffect(source('initial-atlas'))
    const oldReplacement = instance.replace(source('old-atlas'), false)
    const newReplacement = instance.replace(source('new-atlas'), false)
    const currentTexture = textureSource(new Uint8Array([0, 255, 0, 255]), 1, 1)
    resolveNew(currentTexture)
    await newReplacement
    const staleTexture = textureSource(new Uint8Array([255, 0, 0, 255]), 1, 1)
    resolveOld(staleTexture)
    await oldReplacement
    expect(instance.definition.texture).toBe('new-atlas')
    expect(instance.textureStatus.state).toBe('ready')
    expect(instance.billboardBatch).not.toBeNull()
    runtime.dispose()
  })

  it('ignores a stale completion from an older texture refresh', async () => {
    const { runtime, resolveOld, resolveNew } = textureRace()
    const instance = await runtime.loadEffect({
      path: 'stale-texture-refresh.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: { texture: 'textures/particle/atlas' } },
          components: { 'minecraft:emitter_rate_instant': { num_particles: 1 } }
        }
      }
    })
    const batch = instance.billboardBatch!
    const stableTexture = batch.texture

    const oldRefresh = instance.updateTexture()
    const newRefresh = instance.updateTexture()
    const newerTexture = textureSource(new Uint8Array(2 * 1 * 4), 2, 1)
    resolveNew(newerTexture)
    await newRefresh
    expect(instance.textureStatus).toMatchObject({ state: 'ready', width: 2, height: 1 })
    expect(batch.texture).toBe(stableTexture)

    const staleTexture = textureSource(new Uint8Array(1 * 1 * 4), 1, 1)
    resolveOld(staleTexture)
    await oldRefresh
    expect(instance.textureStatus).toMatchObject({ state: 'ready', width: 2, height: 1 })
    expect(batch.texture).toBe(stableTexture)
    runtime.dispose()
  })

  it('seeks parametric positions and inherits local emitter velocity', async () => {
    const runtime = new ParticleRuntime({ maxSubSteps: 60 })
    const parametric = await runtime.loadEffect({
      path: 'seek-parametric.json',
      source: {
        particle_effect: {
          description: { basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:emitter_local_space': { position: true },
            'minecraft:particle_lifetime': { max_lifetime: 2 },
            'minecraft:particle_motion_parametric': {
              relative_position: ['variable.ParticleAge', 0, 0]
            }
          }
        }
      }
    })
    await runtime.seek(0.5)
    expect(parametric.particles[0]!.worldPosition.x).toBeCloseTo(
      0.5 * BEDROCK_MODEL_UNITS_PER_BLOCK,
      5
    )

    const attachment = new Group()
    const inherited = await runtime.loadEffect(
      {
        path: 'inherited.json',
        source: {
          particle_effect: {
            description: { basic_render_parameters: {} },
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:emitter_local_space': { position: true, velocity: true },
              'minecraft:particle_lifetime': { max_lifetime: 2 },
              'minecraft:particle_motion_dynamic': { linear_acceleration: [0, 0, 0] }
            }
          }
        }
      },
      { attachment: { transform: attachment, velocity: [1, 0, 0] } }
    )
    runtime.advance(0.5)
    expect(inherited.particles[0]!.worldPosition.x).toBeCloseTo(
      0.5 * BEDROCK_MODEL_UNITS_PER_BLOCK,
      5
    )
    runtime.dispose()
  })
})

describe('ParticleRuntime update queue', () => {
  it('defers admission and keeps later updates behind pending source resolution', async () => {
    let release!: (value: ReturnType<typeof document>) => void
    const resolveParticle = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof document>>(resolve => {
            release = resolve
          })
      )
      .mockImplementationOnce(() => document('second.json'))
    const runtime = new ParticleRuntime({ assets: { resolveParticle } })
    const first = runtime.particleUpdated({ kind: 'particle', path: 'first.json', revision: 1 })
    const second = runtime.particleUpdated({ kind: 'particle', path: 'second.json', revision: 1 })
    expect(resolveParticle).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(resolveParticle).toHaveBeenCalledTimes(1)
    release(document('first.json'))
    expect((await first).affectedPaths).toEqual(['first.json'])
    expect((await second).affectedPaths).toEqual(['second.json'])
    expect(resolveParticle.mock.calls.map(call => call[0])).toEqual(['first.json', 'second.json'])
    runtime.dispose()
  })

  it('continues processing after a source resolver rejects', async () => {
    const resolveParticle = vi
      .fn()
      .mockRejectedValueOnce(new Error('source failed'))
      .mockResolvedValueOnce(document('second.json'))
    const runtime = new ParticleRuntime({ assets: { resolveParticle } })
    const first = runtime.particleUpdated({ kind: 'particle', path: 'first.json', revision: 1 })
    const rejected = expect(first).rejects.toThrow('source failed')
    const second = runtime.particleUpdated({ kind: 'particle', path: 'second.json', revision: 1 })
    await rejected
    expect((await second).affectedPaths).toEqual(['second.json'])
    runtime.dispose()
  })

  it('skips queued updates when disposed during source resolution', async () => {
    let release!: (value: ReturnType<typeof document>) => void
    const resolveParticle = vi.fn(
      () =>
        new Promise<ReturnType<typeof document>>(resolve => {
          release = resolve
        })
    )
    const runtime = new ParticleRuntime({ assets: { resolveParticle } })
    const first = runtime.particleUpdated({ kind: 'particle', path: 'first.json', revision: 1 })
    const second = runtime.particleUpdated({ kind: 'particle', path: 'second.json', revision: 1 })
    await Promise.resolve()
    runtime.dispose()
    release(document('first.json'))
    const fallback = { affectedPaths: [], diagnostics: [], resynchronized: false }
    expect(await first).toEqual(fallback)
    expect(await second).toEqual(fallback)
    expect(resolveParticle).toHaveBeenCalledTimes(1)
  })
})

describe('ParticleRuntime concurrent loads', () => {
  /** Resolves documents after a delay and records how many reads overlap. */
  function delayed(documents: Array<ReturnType<typeof document>>) {
    const byPath = new Map(documents.map(entry => [entry.path, entry]))
    const reads = { active: 0, peak: 0, paths: [] as string[] }
    const resolveParticle = async (path: string) => {
      reads.paths.push(path)
      reads.peak = Math.max(reads.peak, ++reads.active)
      await new Promise(resolve => setTimeout(resolve, path.includes('slow') ? 5 : 1))
      reads.active--
      return byPath.get(path) ?? null
    }
    return { reads, resolveParticle }
  }

  it('loads sibling dependencies together and flattens a shared dependency for each', async () => {
    const root = document('root.json', ['slow.json', 'right.json', 'missing.json'])
    const slow = document('slow.json', ['leaf.json'])
    const right = document('right.json', ['leaf.json', 'root.json'])
    const { reads, resolveParticle } = delayed([root, slow, right, document('leaf.json')])
    const runtime = new ParticleRuntime({ assets: { resolveParticle } })
    await runtime.loadEffect(root)
    expect(reads.peak).toBe(3)
    expect(reads.paths.filter(path => path === 'leaf.json')).toHaveLength(1)
    expect(root.dependencies).toEqual([
      'slow.json',
      'leaf.json',
      'right.json',
      'root.json',
      'missing.json'
    ])
    expect(slow.dependencies).toEqual(['leaf.json'])
    runtime.dispose()
  })

  it('reloads dependents together, reads a shared root once and reports them in order', async () => {
    const slow = document('slow-a.json', ['leaf.json'])
    const fast = document('b.json', ['leaf.json'])
    const { reads, resolveParticle } = delayed([slow, fast, document('leaf.json')])
    const runtime = new ParticleRuntime({ assets: { resolveParticle } })
    for (const root of [slow, slow, fast]) await runtime.loadEffect(root)
    reads.peak = 0
    reads.paths.length = 0
    const result = await runtime.particleUpdated({
      path: 'leaf.json',
      kind: 'particle',
      revision: 1,
      content: document('leaf.json')
    })
    expect(result.affectedPaths).toEqual(['leaf.json', 'slow-a.json', 'b.json'])
    expect(reads.peak).toBe(2)
    expect(reads.paths.sort()).toEqual(['b.json', 'slow-a.json'])
    runtime.dispose()
  })
})

describe('particle event playback', () => {
  const parent = {
    path: 'root.json',
    source: {
      particle_effect: {
        components: {
          'minecraft:emitter_rate_instant': { num_particles: 1 },
          'minecraft:emitter_lifetime_once': { active_time: 10 },
          'minecraft:particle_initial_speed': [2, 0, 0],
          'minecraft:particle_lifetime_events': { creation_event: 'spawn' }
        },
        events: {
          spawn: { particle_effect: { effect: 'child.json', type: 'particle_with_velocity' } }
        }
      }
    }
  }
  const child = {
    path: 'child.json',
    source: {
      particle_effect: {
        description: { basic_render_parameters: { texture: 'child-atlas' } },
        components: {
          'minecraft:emitter_rate_manual': { max_particles: 4 },
          'minecraft:emitter_lifetime_once': { active_time: 10 },
          'minecraft:particle_motion_dynamic': { linear_acceleration: [0, 0, 0] },
          'minecraft:particle_lifetime_expression': { max_lifetime: 2 }
        }
      }
    }
  }
  function register(runtime: ParticleRuntime) {
    runtime.removeEffect(runtime.attachEffect({ autoStart: false }, child))
  }
  const delayedParent = {
    ...parent,
    source: {
      particle_effect: {
        ...parent.source.particle_effect,
        components: {
          ...parent.source.particle_effect.components,
          'minecraft:particle_lifetime_events': { timeline: { '0.25': 'spawn' } }
        }
      }
    }
  }

  it('advances a child born at the start of a steady emission step', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.25 })
    try {
      register(runtime)
      const root = await runtime.loadEffect({
        ...parent,
        source: {
          particle_effect: {
            ...parent.source.particle_effect,
            components: {
              'minecraft:emitter_rate_steady': { spawn_rate: 4, max_particles: 1 },
              'minecraft:particle_lifetime_events': { creation_event: 'spawn' }
            }
          }
        }
      })
      runtime.advance(0.25)
      const nested = [...runtime.effects].find(effect => effect !== root)!
      expect(nested.elapsedTimeSeconds).toBe(0.25)
    } finally {
      runtime.dispose()
    }
  })

  it.each([false, true])(
    'starts a manual particle at age zero at the end of a live step (remove another root: %s)',
    async remove => {
      let removeOther: (() => void) | undefined
      const runtime = new ParticleRuntime({ fixedStep: 0.25, onEffectEvent: () => removeOther?.() })
      try {
        register(runtime)
        const root = await runtime.loadEffect(delayedParent)
        if (remove) {
          const other = await runtime.loadEffect(document('other.json'))
          removeOther = () => runtime.removeEffect(other)
        }
        runtime.advance(0.25)
        await new Promise(resolve => setTimeout(resolve, 0))
        const nested = [...runtime.effects].find(effect => effect !== root)!
        expect(nested.particles[0]!.age).toBe(0)
        runtime.advance(0.25)
        expect(nested.particles[0]!.age).toBe(0.25)
      } finally {
        runtime.dispose()
      }
    }
  )

  it('does not fire child timeline sounds after a seek is canceled during texture loading', async () => {
    let finish!: (value: null) => void
    const pending = new Promise<null>(resolve => {
      finish = resolve
    })
    const onSoundEvent = vi.fn()
    const runtime = new ParticleRuntime({
      fixedStep: 0.25,
      onSoundEvent,
      assets: { resolveTexture: path => (path === 'child-atlas' ? pending : null) }
    })
    try {
      runtime.removeEffect(
        runtime.attachEffect(
          { autoStart: false },
          {
            ...child,
            source: {
              particle_effect: {
                ...child.source.particle_effect,
                components: {
                  ...child.source.particle_effect.components,
                  'minecraft:emitter_lifetime_events': { timeline: { '0.25': 'click' } }
                },
                events: { click: { sound_effect: { event_name: 'random.click' } } }
              }
            }
          }
        )
      )
      await runtime.loadEffect(delayedParent)
      let current = true
      const seeking = runtime.seek(1, () => current)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(runtime.effects.size).toBe(2)
      current = false
      finish(null)
      await seeking
      expect(onSoundEvent).not.toHaveBeenCalled()
    } finally {
      runtime.dispose()
    }
  })

  it('catches up a separate clock during a canceled seek', async () => {
    let finish!: (value: null) => void
    const pending = new Promise<null>(resolve => {
      finish = resolve
    })
    const runtime = new ParticleRuntime({
      fixedStep: 0.25,
      assets: { resolveTexture: path => (path === 'child-atlas' ? pending : null) }
    })
    try {
      register(runtime)
      await runtime.loadEffect(delayedParent)
      let current = true
      const seeking = runtime.seek(1, () => current)
      await new Promise(resolve => setTimeout(resolve, 0))
      current = false
      const clock = { id: Symbol() }
      runtime.resetClock(clock, 0.5)
      const other = await runtime.loadEffect(parent, { clock, clockStart: 0 })
      finish(null)
      await seeking
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(
        [...runtime.effects].find(effect => effect !== other && effect.clock === clock)!
          .elapsedTimeSeconds
      ).toBe(0.5)
    } finally {
      runtime.dispose()
    }
  })

  it('advances a child after the retained parent has expired', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.25 })
    try {
      register(runtime)
      const root = await runtime.loadEffect(
        {
          path: 'short',
          source: {
            particle_effect: {
              components: {
                'minecraft:emitter_lifetime_once': { active_time: 0.25 },
                'minecraft:emitter_lifetime_events': { expiration_event: 'spawn' }
              },
              events: parent.source.particle_effect.events
            }
          }
        },
        { retainOnCompletion: true }
      )
      runtime.advance(0.25)
      const nested = [...runtime.effects].find(effect => effect !== root)!
      expect(nested.elapsedTimeSeconds).toBe(0)
      runtime.advance(0.25)
      expect(nested.elapsedTimeSeconds).toBe(0.25)
    } finally {
      runtime.dispose()
    }
  })

  it('discards unresolved events after a seek is canceled at another root', async () => {
    let finish!: (value: typeof child) => void
    const pending = new Promise<typeof child>(resolve => {
      finish = resolve
    })
    const runtime = new ParticleRuntime({
      fixedStep: 0.25,
      assets: { resolveParticle: () => pending }
    })
    try {
      await runtime.loadEffect(delayedParent)
      const second = await runtime.loadEffect(document('second'))
      let current = true
      vi.spyOn(second, 'seek').mockImplementationOnce(async () => {
        current = false
      })
      await runtime.seek(1, () => current)
      finish(child)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(runtime.effects.size).toBe(2)
    } finally {
      runtime.dispose()
    }
  })

  it('applies manual particle UV assignments while waiting for the texture', async () => {
    let finish!: (value: null) => void
    const pending = new Promise<null>(resolve => {
      finish = resolve
    })
    const runtime = new ParticleRuntime({
      fixedStep: 0.25,
      assets: { resolveTexture: path => (path === 'child-atlas' ? pending : null) }
    })
    try {
      runtime.removeEffect(
        runtime.attachEffect(
          { autoStart: false },
          {
            ...child,
            source: {
              particle_effect: {
                ...child.source.particle_effect,
                components: {
                  ...child.source.particle_effect.components,
                  'minecraft:particle_motion_dynamic': { linear_acceleration: ['v.r', 0, 0] },
                  'minecraft:particle_appearance_billboard': {
                    uv: { uv: ['v.r=v.r+1; return v.r;', 0], uv_size: [1, 1] }
                  }
                }
              }
            }
          }
        )
      )
      const clock = { id: Symbol() }
      const root = await runtime.loadEffect(parent, { clock, clockStart: 0 })
      runtime.advanceTo(clock, 0.5)
      finish(null)
      await new Promise(resolve => setTimeout(resolve, 0))
      const particle = [...runtime.effects].find(effect => effect !== root)!.particles[0]!
      expect(particle.variables.r).toBe(3)
      expect(particle.worldPosition.x).toBe(20)
    } finally {
      runtime.dispose()
    }
  })

  it('restores a manual child and its own creation event on a child edit', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.25 })
    const middle = {
      ...child,
      source: {
        particle_effect: {
          ...child.source.particle_effect,
          components: {
            ...child.source.particle_effect.components,
            'minecraft:particle_lifetime_events': { creation_event: 'spawn' }
          },
          events: { spawn: { particle_effect: { effect: 'leaf', type: 'particle_with_velocity' } } }
        }
      }
    }
    try {
      runtime.removeEffect(runtime.attachEffect({ autoStart: false }, { ...child, path: 'leaf' }))
      runtime.removeEffect(runtime.attachEffect({ autoStart: false }, middle))
      await runtime.loadEffect(parent)
      runtime.advance(0.25)
      await runtime.particleUpdated({
        kind: 'particle',
        path: child.path,
        revision: 1,
        content: middle
      })
      expect([...runtime.effects].map(effect => effect.path)).toEqual([
        'root.json',
        'child.json',
        'leaf'
      ])
      for (const effect of runtime.effects) expect(effect.particles[0]!.age).toBeCloseTo(0.25)
      expect([...runtime.effects][1]!.particles[0]!.worldPosition.x).toBe(8)
    } finally {
      runtime.dispose()
    }
  })

  it('resumes the same child and keeps the fractional step after a scrub', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.25 })
    try {
      register(runtime)
      const root = await runtime.loadEffect(parent)
      await runtime.seek(0.5)
      const child = [...runtime.effects][1]!
      runtime.advance(0.125)
      runtime.pause()
      runtime.resume()
      runtime.advance(0.125)
      expect(runtime.effects.has(child)).toBe(true)
      expect(child.elapsedTimeSeconds).toBe(0.75)
      expect(root.elapsedTimeSeconds).toBe(0.75)
      await runtime.reset(false)
      expect(runtime.effects.size).toBe(2)
      for (const effect of runtime.effects) expect(effect.active).toBe(false)
    } finally {
      runtime.dispose()
    }
  })

  it.each([parent, delayedParent])(
    'restarts from the parent without replaying old manual emissions',
    async source => {
      const runtime = new ParticleRuntime({ fixedStep: 0.25 })
      try {
        register(runtime)
        const root = await runtime.loadEffect(source)
        runtime.advance(0.25)
        runtime.pause()
        await runtime.reset()
        const children = [...runtime.effects].filter(effect => effect !== root)
        expect(children.reduce((count, effect) => count + effect.particles.length, 0)).toBe(
          source === parent ? 1 : 0
        )
      } finally {
        runtime.dispose()
      }
    }
  )

  it('catches up each generation of a replaced child tree', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.25 })
    try {
      register(runtime)
      runtime.removeEffect(
        runtime.attachEffect({ autoStart: false }, { ...parent, path: 'middle' })
      )
      const source = {
        ...parent,
        source: {
          particle_effect: {
            ...parent.source.particle_effect,
            events: { spawn: { particle_effect: { effect: 'middle' } } }
          }
        }
      }
      await runtime.loadEffect(source)
      runtime.advance(0.5)
      await runtime.particleUpdated({
        kind: 'particle',
        path: parent.path,
        revision: 1,
        content: source
      })
      expect([...runtime.effects].map(effect => effect.elapsedTimeSeconds)).toEqual([0.5, 0.5, 0.5])
    } finally {
      runtime.dispose()
    }
  })

  it('replaces the child tree when editing the parent at a nonzero time', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.25 })
    try {
      register(runtime)
      const root = await runtime.loadEffect(parent)
      const previous = [...runtime.effects].find(effect => effect !== root)!
      runtime.advance(0.25)
      await runtime.particleUpdated({
        kind: 'particle',
        path: parent.path,
        revision: 1,
        content: parent
      })
      expect(runtime.effects.has(previous)).toBe(false)
      expect(runtime.effects.size).toBe(2)
      const next = [...runtime.effects].find(effect => effect !== root)!
      expect(next.particles[0]!.age).toBeCloseTo(0.25)
    } finally {
      runtime.dispose()
    }
  })

  it('discards unresolved child events from the previous parent definition', async () => {
    let finish!: (value: typeof child) => void
    const pending = new Promise<typeof child>(resolve => {
      finish = resolve
    })
    const runtime = new ParticleRuntime({ assets: { resolveParticle: () => pending } })
    try {
      await runtime.loadEffect(parent)
      await runtime.particleUpdated({
        kind: 'particle',
        path: parent.path,
        revision: 1,
        content: document(parent.path)
      })
      finish(child)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(runtime.effects.size).toBe(1)
    } finally {
      runtime.dispose()
    }
  })

  it.each([1, 2])(
    'counts each clock step once across delayed child texture load (budget %s)',
    async maxSubSteps => {
      let finish!: (value: null) => void
      const pending = new Promise<null>(resolve => {
        finish = resolve
      })
      const runtime = new ParticleRuntime({
        fixedStep: 0.25,
        maxSubSteps,
        assets: { resolveTexture: path => (path === 'child-atlas' ? pending : null) }
      })
      const clock = { id: Symbol('clock') }
      try {
        register(runtime)
        const root = await runtime.loadEffect(parent, { clock, clockStart: 0 })
        const nested = [...runtime.effects].find(effect => effect !== root)!
        runtime.advanceTo(clock, 0.5)
        finish(null)
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(nested.elapsedTimeSeconds).toBe(0.25 * maxSubSteps)
        expect(nested.particles[0]!.age).toBe(0.25 * maxSubSteps)
        runtime.advanceTo(clock, 0.5)
        expect(nested.elapsedTimeSeconds).toBe(0.5)
      } finally {
        runtime.dispose()
      }
    }
  )

  it('keeps the emitted manual particle and inherited velocity on seek', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.1 })
    try {
      register(runtime)
      const root = await runtime.loadEffect(parent)
      await runtime.seek(0.1)
      const nested = [...runtime.effects].find(effect => effect !== root)!
      expect(nested.particles).toHaveLength(1)
      expect(nested.particles[0]!.age).toBeCloseTo(0.1)
      expect(nested.particles[0]!.worldPosition.x).toBeCloseTo(0.2 * BEDROCK_MODEL_UNITS_PER_BLOCK)
    } finally {
      runtime.dispose()
    }
  })
})

function textureSource(data: Uint8Array, width: number, height: number) {
  return { image: { data, width, height }, repeat: { x: 1, y: 1 }, colorSpace: '' }
}

it.each(['variable.particle_random_1', 'v.ParticleRandom1'])(
  'resamples UV when a curve overrides %s',
  async name => {
    const runtime = new ParticleRuntime({ fixedStep: 0.25 })
    try {
      const instance = await runtime.loadEffect({
        source: {
          particle_effect: {
            curves: { [name]: { input: 'v.particle_age', nodes: [0, 8] } },
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 2 },
              'minecraft:particle_lifetime_expression': { max_lifetime: 2 },
              'minecraft:particle_appearance_billboard': {
                uv: {
                  texture_width: 8,
                  texture_height: 1,
                  uv: ['v.particle_random_1', 0],
                  uv_size: [1, 1]
                }
              }
            }
          }
        }
      })
      runtime.advance(0.25)
      expect(instance.particles.map(particle => particle.uvX)).toEqual([0.25, 0.25])
    } finally {
      runtime.dispose()
    }
  }
)

it('resamples a particle age UV with spaces around the dot', async () => {
  const runtime = new ParticleRuntime({ fixedStep: 0.25 })
  try {
    const instance = await runtime.loadEffect({
      source: {
        particle_effect: {
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:particle_lifetime_expression': { max_lifetime: 2 },
            'minecraft:particle_appearance_billboard': {
              uv: {
                texture_width: 8,
                texture_height: 1,
                uv: ['v . particle_age * 8', 0],
                uv_size: [1, 1]
              }
            }
          }
        }
      }
    })
    runtime.advance(0.25)
    expect(instance.particles[0]!.uvX).toBe(0.25)
  } finally {
    runtime.dispose()
  }
})
