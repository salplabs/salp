import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { ParticleRuntime } from '@salpland/particle-renderer/three'
import { previewAgentParticle } from './agentParticlePreview'
import { renderAgentFrames } from '~/shared/preview/agentPreviewRenderer'

vi.mock('~/shared/preview/agentPreviewRenderer', () => ({ renderAgentFrames: vi.fn() }))
const value = {
  particle_effect: {
    description: { identifier: 'demo:preview' },
    components: {
      'minecraft:emitter_rate_instant': { num_particles: 4 },
      'minecraft:emitter_lifetime_once': { active_time: 1 },
      'minecraft:emitter_shape_sphere': { radius: 1, direction: 'outwards' },
      'minecraft:particle_lifetime_expression': { max_lifetime: 2 },
      'minecraft:particle_initial_speed': 'math.random(0.1, 1) + variable.speed',
      'minecraft:particle_motion_dynamic': {},
      'minecraft:particle_appearance_billboard': { size: [0.1, 0.1] }
    }
  }
}
beforeEach(() => vi.restoreAllMocks())
it('uses fixed seeds and explicit variables, with each sample independent of other contact-sheet times', async () => {
  let effect: Awaited<ReturnType<ParticleRuntime['loadEffect']>> | undefined
  const original = ParticleRuntime.prototype.loadEffect
  vi.spyOn(ParticleRuntime.prototype, 'loadEffect').mockImplementation(async function (
    this: ParticleRuntime,
    ...args
  ) {
    const loaded = await original.apply(this, args)
    effect = loaded
    return loaded
  })
  const capture = async (times: number[], seed = 42, speed = 1) => {
    const samples: number[][][] = []
    vi.mocked(renderAgentFrames).mockImplementationOnce(async input => {
      for (const frame of input.frames) {
        await input.beforeFrame(frame.time, null as never)
        samples.push(effect!.particles.map(particle => particle.worldPosition.toArray()))
      }
      return []
    })
    await previewAgentParticle({
      value,
      path: 'RP/effect.json',
      times,
      seed,
      variables: { speed },
      isCurrent: () => true
    })
    return samples
  }
  const first = await capture([0, 1])
  expect(first[1]).toHaveLength(4)
  expect(await capture([0, 1])).toEqual(first)
  expect((await capture([1]))[0]).toEqual(first[1])
  expect(await capture([1], 13)).not.toEqual([first[1]])
  expect(await capture([1], 42, 2)).not.toEqual([first[1]])
})
it('releases the isolated particle runtime after capture fails', async () => {
  const dispose = vi.spyOn(ParticleRuntime.prototype, 'dispose')
  vi.mocked(renderAgentFrames).mockImplementationOnce(async input => {
    await input.beforeFrame(0, null as never)
    throw new Error('GPU unavailable')
  })
  await expect(
    previewAgentParticle({
      value,
      path: 'RP/effect.json',
      times: [0],
      seed: 1,
      variables: {},
      isCurrent: () => true
    })
  ).rejects.toThrow('GPU unavailable')
  expect(dispose).toHaveBeenCalledOnce()
})

it('simulates linked effects and describes the effect as a recipe', async () => {
  const flash = structuredClone(value) as Record<string, any>
  flash.particle_effect.events = {
    debris: { particle_effect: { effect: 'demo:debris', type: 'emitter' } },
    lost: { particle_effect: { effect: 'demo:gone', type: 'emitter' } }
  }
  flash.particle_effect.components['minecraft:emitter_lifetime_events'] = {
    creation_event: ['debris', 'lost']
  }
  vi.mocked(renderAgentFrames).mockImplementationOnce(async input => {
    await input.beforeFrame(0.5, null as never)
    return []
  })
  const result = await previewAgentParticle({
    value: flash,
    path: 'RP/particles/flash.json',
    times: [0.5],
    seed: 1,
    variables: { speed: 1 },
    isCurrent: () => true,
    sources: {
      readText: async path => {
        if (path !== 'RP/particles/debris.json') throw new Error('missing')
        return JSON.stringify(value)
      },
      requestLightningFind: async ({ matches }) =>
        matches[0] === 'demo:debris' ? ['RP/particles/debris.json'] : []
    }
  })
  expect(result.counts).toEqual([8])
  expect(result.recipe).toMatchObject({
    identifier: 'demo:preview',
    sections: { emit: expect.stringContaining('Burst of 4') },
    linked: [
      { effect: 'demo:debris', path: 'RP/particles/debris.json' },
      { effect: 'demo:gone', path: null }
    ]
  })
  expect(result.recipe.events[0]).toMatchObject({
    name: 'debris',
    when: ['emitter starts'],
    does: ['starts demo:debris (emitter)']
  })
})
