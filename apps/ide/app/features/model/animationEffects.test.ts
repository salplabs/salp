import { describe, expect, it, vi } from 'vitest'
import { documentEffects, resolveParticleOwnerPaths, readParticleEffect } from './animationEffects'
import { parseAnimationDocument } from '@salplabs/editor-model'

describe('animationEffects', () => {
  it('collects particle effect short names from clip extras', async () => {
    const doc = await parseAnimationDocument(`{
      "format_version": "1.8.0",
      "animations": {
        "animation.test": {
          "bones": {},
          "particle_effects": {
            "0.0": { "effect": "smoke" },
            "0.5": [{ "effect": "minecraft:basic_flame" }, { "effect": "smoke" }]
          }
        }
      }
    }`)
    expect(documentEffects(doc).particles.sort()).toEqual(['minecraft:basic_flame', 'smoke'])
  })

  it('resolves an animation short name through its client entity mapping', async () => {
    const ownerPaths = await resolveParticleOwnerPaths(
      {
        requestLightningFind: async ({ fileType }) =>
          fileType === 'clientEntity' ? ['RP/entity/hero.json'] : []
      },
      'RP/animations/hero.animation.json',
      ['animation.hero'],
      ['geometry.hero']
    )
    const resolved = await readParticleEffect(
      {
        requestLightningFind: async ({ matches }) =>
          matches.includes('demo:lumia') ? ['RP/particles/lumia.json'] : [],
        readBytes: vi.fn(),
        readText: async path =>
          path.includes('/particles/')
            ? '{"particle_effect":{}}'
            : JSON.stringify({
                'minecraft:client_entity': {
                  description: { particle_effects: { lumia: 'demo:lumia' } }
                }
              }),
        parseJsonc: async text => JSON.parse(text)
      },
      'lumia',
      ownerPaths
    )
    expect(resolved).toMatchObject({ path: 'RP/particles/lumia.json' })
  })

  it('starts every owner lookup before any resolves and collects paths in request order', async () => {
    const keys = [
      'clientEntity:animationIdentifier',
      'attachable:animationIdentifier',
      'clientEntity:geometryIdentifier',
      'attachable:geometryIdentifier'
    ]
    let started = 0
    const resolvers = new Map<string, () => void>()
    const pending = resolveParticleOwnerPaths(
      {
        requestLightningFind: async ({ fileType, cacheKey }) => {
          const key = `${fileType}:${cacheKey}`
          started += 1
          await new Promise<void>(resolve => resolvers.set(key, resolve))
          if (key === 'attachable:animationIdentifier') throw new Error('index absent')
          return [`RP/${key}.json`]
        }
      },
      'RP/entity/seed.json',
      ['animation.a'],
      ['geometry.a']
    )
    await vi.waitFor(() => expect(started).toBe(keys.length))
    for (const key of [...keys].reverse()) resolvers.get(key)!()
    expect(await pending).toEqual([
      'RP/entity/seed.json',
      'RP/clientEntity:animationIdentifier.json',
      'RP/clientEntity:geometryIdentifier.json',
      'RP/attachable:geometryIdentifier.json'
    ])
  })

  it('does not guess a filename for an unowned short name', async () => {
    await expect(
      readParticleEffect(
        {
          requestLightningFind: async () => [],
          readBytes: vi.fn(),
          readText: async () => '{}',
          parseJsonc: async text => JSON.parse(text)
        },
        'hook_burst',
        []
      )
    ).resolves.toEqual({ kind: 'particle', name: 'hook_burst' })
  })
})
