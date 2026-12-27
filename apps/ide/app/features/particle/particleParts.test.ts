import { createSignal, flush } from '@solidjs/signals'
import { traceParticleEffect } from '@salpland/particle-renderer/three'
import { describe, expect, it, vi } from 'vite-plus/test'
import { createLifetime } from '~/runtime/owner'
import type { ParticlePreviewContext } from '~/shared/preview/previewContext'
import { createParticleParts } from './runtime/particleParts'
import { copyParticlePreviewSettings, DEFAULT_PARTICLE_PREVIEW_SETTINGS } from './types'

const effect = (
  identifier: string,
  starts: Record<string, string>,
  components: Record<string, unknown> = {}
) => ({
  particle_effect: {
    description: { identifier, basic_render_parameters: {} },
    events: Object.fromEntries(
      Object.entries(starts).map(([event, other]) => [
        event,
        { particle_effect: { effect: other, type: 'emitter' } }
      ])
    ),
    components: {
      'minecraft:emitter_rate_instant': { num_particles: 1 },
      'minecraft:emitter_lifetime_once': { active_time: 1 },
      'minecraft:emitter_shape_point': {},
      'minecraft:particle_lifetime_expression': { max_lifetime: 0.5 },
      ...components
    }
  }
})
const FILES: Record<string, Record<string, unknown>> = {
  'RP/particles/flash.json': effect(
    'demo:flash',
    { early: 'demo:debris', late: 'demo:puff', nowhere: 'demo:gone' },
    {
      'minecraft:emitter_lifetime_events': {
        creation_event: 'early',
        timeline: { '0.2': 'late', '0.3': 'nowhere' }
      }
    }
  ),
  // Puffs come from the debris too, later; and the debris starts the flash again.
  'RP/particles/debris.json': effect(
    'demo:debris',
    { over: 'demo:puff', again: 'demo:flash' },
    { 'minecraft:particle_lifetime_events': { expiration_event: 'over' } }
  ),
  'RP/particles/puff.json': effect('demo:puff', {})
}

describe('particle parts', () => {
  it('finds what an effect starts, once each, and when each first plays', async () => {
    const context = {
      readText: async (path: string) => {
        if (FILES[path]) return JSON.stringify(FILES[path])
        throw new Error('missing')
      },
      parseJsonc: async (text: string) => JSON.parse(text),
      entities: {
        requestLightningFind: async ({ matches }: { matches: string[] }) =>
          Object.keys(FILES).filter(
            path => `demo:${path.split('/').at(-1)!.replace('.json', '')}` === matches[0]
          )
      }
    } as unknown as ParticlePreviewContext
    const path = 'RP/particles/flash.json'
    const root = await traceParticleEffect({
      document: { path, source: FILES[path]! },
      runtime: { fixedStep: 1 / 60 },
      duration: 2
    })
    const scope = createLifetime(null)
    const parts = scope.run(() => {
      const [trace] = createSignal(root)
      return createParticleParts({
        context: () => context,
        path: () => path,
        source: () => FILES[path]!,
        links: () => null,
        settings: copyParticlePreviewSettings(DEFAULT_PARTICLE_PREVIEW_SETTINGS),
        locator: () => null,
        trace
      })
    })
    await vi.waitFor(() => {
      flush()
      expect(parts.run('RP/particles/puff.json')).toBeTruthy()
    })
    expect(parts.list().map(part => [part.depth, part.id, part.path !== null])).toEqual([
      [0, path, true],
      [1, 'RP/particles/debris.json', true],
      [2, 'RP/particles/puff.json', true],
      [1, 'demo:gone', false]
    ])
    expect(parts.run('RP/particles/debris.json')!.start).toBeCloseTo(0, 1)
    // The flash starts it at 0.2 seconds, before the first debris dies.
    expect(parts.run('RP/particles/puff.json')!.start).toBeCloseTo(0.2, 1)
    // The last puff follows the debris and lives half a second.
    expect(parts.lastEnd()).toBeCloseTo(1, 1)
    scope.dispose()
  })
})
