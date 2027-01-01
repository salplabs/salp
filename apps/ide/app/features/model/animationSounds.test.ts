import { readFileSync } from 'node:fs'
import { makeFsb } from '~/workbench/audio/fsbTestFixtures'
import { describe, expect, it, vi } from 'vitest'
import type { AnimationDocument } from '@salplabs/editor-model'
import {
  collectSoundEffectNames,
  createAnimationSoundPlayer,
  resolveSoundEffects,
  type AnimationSoundSample
} from './animationSounds'

/** Resolve the sounds a document's clips name, as the timeline asks for them. */
const resolveAnimationSounds = (
  context: Parameters<typeof resolveSoundEffects>[0],
  document: AnimationDocument,
  ownerPaths: string[],
  seedPath?: string
) => resolveSoundEffects(context, collectSoundEffectNames(document), ownerPaths, seedPath)

const animation = (effects: unknown): AnimationDocument =>
  ({
    formatVersion: '1.8.0',
    extras: {},
    animations: { walk: { bones: {}, extras: { sound_effects: effects } } }
  }) as AnimationDocument
const flush = async () => {
  for (let index = 0; index < 8; index++) await Promise.resolve()
}

function project(entries: Record<string, unknown>, assets: string[]) {
  return {
    readText: vi.fn(async (path: string) => {
      if (!(path in entries)) throw new Error('Missing file')
      return JSON.stringify(entries[path])
    }),
    readBytes: vi.fn(async (path: string) => {
      if (!assets.includes(path)) throw new Error('Missing asset')
      return new Uint8Array([1, 2, 3])
    }),
    parseJsonc: async (text: string) => JSON.parse(text),
    requestLightningFind: vi.fn(async () =>
      Object.keys(entries).filter(path => path.endsWith('/sounds/sound_definitions.json'))
    ),
    listFiles: async () => assets
  }
}

function audioHarness(
  samples: AnimationSoundSample[] = [{ path: 'RP/sounds/step.ogg', weight: 1, volume: 1, pitch: 1 }]
) {
  const elements: Array<ReturnType<typeof makeAudio>> = []
  const makeAudio = () => ({
    src: '',
    volume: 1,
    playbackRate: 1,
    preservesPitch: true,
    play: vi.fn(async () => undefined),
    pause: vi.fn(),
    load: vi.fn(),
    removeAttribute: vi.fn(),
    onended: null as (() => void) | null,
    onerror: null as (() => void) | null
  })
  const options = {
    readBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
    createAudio: () => {
      const audio = makeAudio()
      elements.push(audio)
      return audio
    },
    createUrl: vi.fn((_blob: Blob) => `blob:voice-${elements.length}`),
    revokeUrl: vi.fn(),
    onError: vi.fn(),
    random: () => 0.5
  }
  const sounds = new Map([['step', samples]])
  return { elements, options, sounds }
}

describe('animation sound asset resolution', () => {
  it('collects unique valid sound event aliases including event arrays', () => {
    expect(
      collectSoundEffectNames(
        animation({ 0: [{ effect: 'step' }, null, { effect: 'step' }], 1: { effect: 'land' } })
      )
    ).toEqual(['step', 'land'])
  })

  it.each(['minecraft:client_entity', 'minecraft:attachable'])(
    'resolves %s aliases and sample variants inside its pack',
    async ownerKind => {
      const ownerPath =
        ownerKind === 'minecraft:attachable'
          ? 'packs/hero/attachables/hero.json'
          : 'packs/hero/entity/hero.json'
      const context = project(
        {
          [ownerPath]: { [ownerKind]: { description: { sound_effects: { step: 'hero.step' } } } },
          'packs/hero/sounds/sound_definitions.json': {
            sound_definitions: {
              'hero.step': {
                sounds: [
                  'sounds/step1',
                  {
                    name: 'sounds/step2',
                    volume: [0.25, 0.75],
                    pitch: { min: 0.8, max: 1.2 },
                    weight: 3
                  },
                  { name: 'sounds/muted', weight: 0 }
                ]
              }
            }
          }
        },
        [
          'packs/hero/sounds/step1.ogg',
          'packs/hero/sounds/step1.wav',
          'packs/hero/sounds/step2.wav'
        ]
      )
      const result = await resolveAnimationSounds(context, animation({ 0: { effect: 'step' } }), [
        ownerPath
      ])
      expect(result.unresolved).toEqual([])
      expect(result.sounds.get('step')).toEqual([
        { path: 'packs/hero/sounds/step1.ogg', weight: 1, volume: 1, pitch: 1 },
        { path: 'packs/hero/sounds/step2.wav', weight: 3, volume: [0.25, 0.75], pitch: [0.8, 1.2] }
      ])
    }
  )

  it('never resolves a missing owner sample from another pack or an external/traversing reference', async () => {
    const context = project(
      {
        'RP/entity/hero.json': {
          'minecraft:client_entity': { description: { sound_effects: { step: 'hero.step' } } }
        },
        'RP/sounds/sound_definitions.json': {
          sound_definitions: {
            'hero.step': {
              sounds: [
                '../other.ogg',
                'https://example.com/step.ogg',
                '/other.ogg',
                'sounds/missing'
              ]
            }
          }
        },
        'other/sounds/sound_definitions.json': {
          sound_definitions: { 'hero.step': { sounds: ['sounds/step'] } }
        }
      },
      ['other/sounds/step.ogg', 'RP/../other.ogg']
    )
    const result = await resolveAnimationSounds(context, animation({ 0: { effect: 'step' } }), [
      'RP/entity/hero.json'
    ])
    expect(result.unresolved).toEqual(['step'])
    expect(result.sounds.size).toBe(0)
  })

  it('plays vanilla events, for the project, its aliases and its own definitions', async () => {
    const vanilla = `__vanilla__/stable/1.26.0/${'a'.repeat(40)}/resource_pack/`
    const definition = (name: string) => ({ sounds: [name] })
    const context = project(
      {
        'RP/entity/pig.entity.json': {
          'minecraft:client_entity': {
            description: { sound_effects: { say: 'mob.pig.say', own: 'demo.oink' } }
          }
        },
        'RP/sounds/sound_definitions.json': {
          sound_definitions: { 'demo.oink': definition('sounds/mob/pig/say2') }
        },
        [`${vanilla}sounds/sound_definitions.json`]: {
          sound_definitions: { 'mob.pig.say': definition('sounds/mob/pig/say1') }
        }
      },
      // The layered reader finds vanilla's file at the project's path too.
      [`${vanilla}sounds/mob/pig/say1.fsb`, 'RP/sounds/mob/pig/say2.fsb']
    )
    context.listFiles = async () => ['RP/entity/pig.entity.json']
    const sample = (path: string) => [{ path, weight: 1, volume: 1, pitch: 1 }]
    const direct = await resolveSoundEffects(context, ['mob.pig.say'], [])
    expect(direct.sounds.get('mob.pig.say')).toEqual(sample(`${vanilla}sounds/mob/pig/say1.fsb`))
    const aliased = await resolveSoundEffects(
      context,
      ['say', 'own'],
      ['RP/entity/pig.entity.json']
    )
    expect(aliased.unresolved).toEqual([])
    expect(aliased.sounds.get('say')).toEqual(sample(`${vanilla}sounds/mob/pig/say1.fsb`))
    expect(aliased.sounds.get('own')).toEqual(sample('RP/sounds/mob/pig/say2.fsb'))
  })

  it('requires an owner alias rather than borrowing an indexed short name', async () => {
    const context = project(
      {
        'RP/entity/hero.json': {
          'minecraft:client_entity': { description: { sound_effects: {} } }
        },
        'other/sounds/sound_definitions.json': {
          sound_definitions: { step: { sounds: ['sounds/step'] } }
        }
      },
      ['other/sounds/step.ogg']
    )
    expect(
      (
        await resolveAnimationSounds(context, animation({ 0: { effect: 'step' } }), [
          'RP/entity/hero.json'
        ])
      ).unresolved
    ).toEqual(['step'])
    expect(context.requestLightningFind).not.toHaveBeenCalled()
  })

  it.each([
    [
      'only the game itself has',
      `__vanilla__/stable/1.26.0/${'a'.repeat(40)}/resource_pack/`,
      undefined
    ],
    ['no file has', 'RP/', { kind: 'sound', name: 'mob.pig.say' }]
  ])('tells a sound that %s from the other', async (_, pack, missing) => {
    const context = project(
      {
        'RP/entity/hero.json': {
          'minecraft:client_entity': { description: { sound_effects: { say: 'mob.pig.say' } } }
        },
        [`${pack}sounds/sound_definitions.json`]: {
          sound_definitions: { 'mob.pig.say': { sounds: ['sounds/mob/pig/say1'] } }
        }
      },
      []
    )
    const result = await resolveSoundEffects(context, ['say'], ['RP/entity/hero.json'])
    expect(result.unresolved).toEqual(['say'])
    expect(result.missing.get('say')).toEqual(missing)
  })

  it.each(['unreadable', 'missing alias', 'missing root', 'invalid root'])(
    'does not borrow another owner when the active owner is %s',
    async state => {
      const seedSources: Record<string, unknown> = {
        'missing alias': { 'minecraft:client_entity': { description: { sound_effects: {} } } },
        'missing root': {},
        'invalid root': { 'minecraft:client_entity': null }
      }
      const context = project(
        {
          ...(state === 'unreadable' ? {} : { 'RP/entity/hero.json': seedSources[state] }),
          'other/entity/hero.json': {
            'minecraft:client_entity': { description: { sound_effects: { step: 'hero.step' } } }
          },
          'other/sounds/sound_definitions.json': {
            sound_definitions: { 'hero.step': { sounds: ['sounds/step'] } }
          }
        },
        ['other/sounds/step.ogg']
      )
      const result = await resolveAnimationSounds(
        context,
        animation({ 0: { effect: 'step' } }),
        ['RP/entity/hero.json', 'other/entity/hero.json'],
        'RP/entity/hero.json'
      )
      expect(result.unresolved).toEqual(['step'])
      expect(result.sounds.size).toBe(0)
      expect(context.requestLightningFind).not.toHaveBeenCalled()
    }
  )

  it.each([
    { 'minecraft:geometry': [] },
    { 'minecraft:geometry': {} },
    { 'geometry.hero': { bones: [] } }
  ])(
    'still resolves inferred owners for geometry beneath an entity folder (%#)',
    async geometrySource => {
      const context = project(
        {
          'RP/models/entity/hero.geo.json': geometrySource,
          'RP/entity/hero.json': {
            'minecraft:client_entity': { description: { sound_effects: { step: 'hero.step' } } }
          },
          'RP/sounds/sound_definitions.json': {
            sound_definitions: { 'hero.step': { sounds: ['sounds/step'] } }
          }
        },
        ['RP/sounds/step.ogg']
      )
      const result = await resolveAnimationSounds(
        context,
        animation({ 0: { effect: 'step' } }),
        ['RP/models/entity/hero.geo.json', 'RP/entity/hero.json'],
        'RP/models/entity/hero.geo.json'
      )
      expect(result.unresolved).toEqual([])
      expect(result.sounds.get('step')?.[0]?.path).toBe('RP/sounds/step.ogg')
    }
  )

  it('recognizes entity directory boundaries inside arbitrarily named packs', async () => {
    const context = project(
      {
        'myentity/hero/entity/hero.json': {
          'minecraft:client_entity': { description: { sound_effects: { step: 'hero.step' } } }
        },
        'myentity/hero/sounds/sound_definitions.json': {
          sound_definitions: { 'hero.step': { sounds: ['sounds/step'] } }
        }
      },
      ['myentity/hero/sounds/step.ogg']
    )
    const result = await resolveAnimationSounds(context, animation({ 0: { effect: 'step' } }), [
      'myentity/hero/entity/hero.json'
    ])
    expect(result.sounds.get('step')?.[0]?.path).toBe('myentity/hero/sounds/step.ogg')
  })

  it('resolves a full event identifier and probes extensionless assets without a file inventory', async () => {
    const { listFiles: _listFiles, ...context } = project(
      {
        'RP/sounds/sound_definitions.json': {
          sound_definitions: { 'hero.step': { sounds: ['sounds/step'] } }
        }
      },
      ['RP/sounds/step.wav']
    )
    const result = await resolveAnimationSounds(
      context,
      animation({ 0: { effect: 'hero.step' } }),
      []
    )
    expect(result.sounds.get('hero.step')?.[0]?.path).toBe('RP/sounds/step.wav')
    expect(context.readBytes.mock.calls.map(call => call[0])).toEqual([
      'RP/sounds/step.ogg',
      'RP/sounds/step.wav'
    ])
  })

  it('resolves sound effects and sample variants concurrently while preserving deterministic order', async () => {
    let findInFlight = 0
    let findPeak = 0
    let readInFlight = 0
    let readPeak = 0
    const entries: Record<string, unknown> = {
      'RP/entity/hero.json': {
        'minecraft:client_entity': {
          description: { sound_effects: { first: 'hero.first', second: 'hero.second' } }
        }
      },
      'RP/sounds/sound_definitions.json': {
        sound_definitions: {
          'hero.first': { sounds: ['sounds/a1', 'sounds/a2'] },
          'hero.second': { sounds: ['sounds/b1'] }
        }
      }
    }
    const assets = new Set(['RP/sounds/a1.ogg', 'RP/sounds/a2.wav', 'RP/sounds/b1.ogg'])
    const context = {
      readText: vi.fn(async (path: string) => {
        if (!(path in entries)) throw new Error('Missing file')
        return JSON.stringify(entries[path])
      }),
      readBytes: vi.fn(async (path: string) => {
        readPeak = Math.max(readPeak, ++readInFlight)
        await new Promise(resolve => setTimeout(resolve, path.includes('a1') ? 10 : 2))
        readInFlight--
        if (!assets.has(path)) throw new Error('Missing asset')
        return new Uint8Array([1, 2, 3])
      }),
      parseJsonc: async (text: string) => JSON.parse(text),
      requestLightningFind: vi.fn(async ({ matches }: { matches?: string[] }) => {
        findPeak = Math.max(findPeak, ++findInFlight)
        await new Promise(resolve => setTimeout(resolve, matches?.[0] === 'hero.first' ? 10 : 2))
        findInFlight--
        return ['RP/sounds/sound_definitions.json']
      })
    }
    const result = await resolveSoundEffects(
      context,
      ['first', 'missing_a', 'second', 'missing_b'],
      ['RP/entity/hero.json'],
      'RP/entity/hero.json'
    )
    expect(findPeak).toBeGreaterThan(1)
    expect(readPeak).toBeGreaterThan(1)
    expect([...result.sounds.keys()]).toEqual(['first', 'second'])
    expect(result.sounds.get('first')?.map(sample => sample.path)).toEqual([
      'RP/sounds/a1.ogg',
      'RP/sounds/a2.wav'
    ])
    expect(result.sounds.get('second')?.map(sample => sample.path)).toEqual(['RP/sounds/b1.ogg'])
    expect(result.unresolved).toEqual(['missing_a', 'missing_b'])
  })

  it('bounds concurrent asset probes when no file list is available', async () => {
    let readInFlight = 0
    let readPeak = 0
    const variants = Array.from({ length: 40 }, (_, index) => `sounds/v${index}`)
    const definitions = Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => [`hero.e${index}`, { sounds: variants }])
    )
    const entries: Record<string, unknown> = {
      'RP/entity/hero.json': {
        'minecraft:client_entity': {
          description: {
            sound_effects: Object.fromEntries(
              Array.from({ length: 10 }, (_, index) => [`e${index}`, `hero.e${index}`])
            )
          }
        }
      },
      'RP/sounds/sound_definitions.json': { sound_definitions: definitions }
    }
    const context = {
      readText: async (path: string) => {
        if (!(path in entries)) throw new Error('Missing file')
        return JSON.stringify(entries[path])
      },
      readBytes: async (path: string) => {
        readPeak = Math.max(readPeak, ++readInFlight)
        await new Promise(resolve => setTimeout(resolve, 1))
        readInFlight--
        if (!path.endsWith('.ogg')) throw new Error('Missing asset')
        return new Uint8Array([1])
      },
      parseJsonc: async (text: string) => JSON.parse(text),
      requestLightningFind: async () => ['RP/sounds/sound_definitions.json']
    }
    const result = await resolveSoundEffects(
      context,
      Array.from({ length: 10 }, (_, index) => `e${index}`),
      ['RP/entity/hero.json'],
      'RP/entity/hero.json'
    )
    expect(result.sounds.size).toBe(10)
    expect(result.sounds.get('e3')?.map(sample => sample.path)).toEqual(
      variants.map(variant => `RP/${variant}.ogg`)
    )
    expect(readPeak).toBeGreaterThan(1)
    expect(readPeak).toBeLessThanOrEqual(64)
  })
})

describe('animation audio voice lifetime', () => {
  it('chooses weighted variants and applies volume/pitch ranges', async () => {
    const { elements, options, sounds } = audioHarness([
      { path: 'a.ogg', weight: 1, volume: 1, pitch: 1 },
      { path: 'b.wav', weight: 3, volume: [0.2, 0.6], pitch: [0.5, 1.5] }
    ])
    const player = createAnimationSoundPlayer(sounds, options)
    player.play('step', {})
    await flush()
    expect(options.readBytes).toHaveBeenCalledWith('b.wav')
    expect(elements[0]?.volume).toBeCloseTo(0.4)
    expect(elements[0]?.playbackRate).toBe(1)
    expect(elements[0]?.preservesPitch).toBe(false)
    player.dispose()
  })

  it('plays crossed events and releases finished media and URLs', async () => {
    const { elements, options, sounds } = audioHarness()
    const player = createAnimationSoundPlayer(sounds, options)
    player.play('step', {})
    await flush()
    expect(elements[0]?.play).toHaveBeenCalledOnce()
    elements[0]?.onended?.()
    expect(elements[0]?.pause).toHaveBeenCalledOnce()
    expect(elements[0]?.removeAttribute).toHaveBeenCalledWith('src')
    expect(options.revokeUrl).toHaveBeenCalledOnce()
    player.dispose()
    expect(options.revokeUrl).toHaveBeenCalledOnce()
  })

  it('says when its last voice ends or is stopped', async () => {
    const { elements, options, sounds } = audioHarness()
    const onIdle = vi.fn()
    const player = createAnimationSoundPlayer(sounds, { ...options, onIdle })
    const walk = {},
      look = {}
    player.play('step', walk)
    player.play('step', look)
    await flush()
    // One of two voices ending leaves the other playing.
    elements[0]?.onended?.()
    expect(onIdle).not.toHaveBeenCalled()
    player.stop(look)
    expect(onIdle).toHaveBeenCalledOnce()
    player.dispose()
  })

  it('stops one stacked clip without interrupting another and disposes all remaining voices', async () => {
    const { elements, options, sounds } = audioHarness()
    const player = createAnimationSoundPlayer(sounds, options)
    const walk = {},
      look = {}
    player.play('step', walk)
    player.play('step', look)
    await flush()
    player.stop(walk)
    expect(elements[0]?.pause).toHaveBeenCalledOnce()
    expect(elements[1]?.pause).not.toHaveBeenCalled()
    player.dispose()
    player.dispose()
    expect(elements[1]?.pause).toHaveBeenCalledOnce()
    expect(options.revokeUrl).toHaveBeenCalledTimes(2)
  })

  it.each(['stop', 'dispose'] as const)(
    'cancels pending reads after %s so late data never starts audio',
    async action => {
      const { elements, options, sounds } = audioHarness()
      let resolve!: (value: Uint8Array<ArrayBuffer>) => void
      options.readBytes.mockImplementationOnce(
        () =>
          new Promise(done => {
            resolve = done
          })
      )
      const player = createAnimationSoundPlayer(sounds, options)
      player.play('step', {})
      player[action]()
      resolve(new Uint8Array([1]))
      await flush()
      expect(elements).toEqual([])
      expect(options.createUrl).not.toHaveBeenCalled()
      player.dispose()
    }
  )

  it('reports blocked playback once and releases rejected/undecodable voices', async () => {
    const { elements, options, sounds } = audioHarness()
    const createAudio = options.createAudio
    options.createAudio = () => {
      const audio = createAudio()
      audio.play.mockRejectedValueOnce(
        Object.assign(new Error('Gesture required'), { name: 'NotAllowedError' })
      )
      return audio
    }
    const player = createAnimationSoundPlayer(sounds, options)
    player.play('step', {})
    await flush()
    expect(options.onError).toHaveBeenCalledWith(expect.stringContaining('blocked'))
    expect(options.revokeUrl).toHaveBeenCalledOnce()
    player.play('step', {})
    await flush()
    expect(elements).toHaveLength(2)
    expect(options.onError).toHaveBeenCalledOnce()
    expect(options.revokeUrl).toHaveBeenCalledTimes(2)
    // Stopping everything ends the playback: the next one reports again.
    player.stop()
    player.play('step', {})
    await flush()
    expect(options.onError).toHaveBeenCalledTimes(2)
    player.dispose()
  })

  it('resolves an FSB animation event and decodes its reference FADPCM sample before playback', async () => {
    const source = new Uint8Array(
      readFileSync(new URL('../../workbench/audio/fixtures/fadpcm-stereo.fsb', import.meta.url))
    )
    const expected = new Uint8Array(
      readFileSync(new URL('../../workbench/audio/fixtures/fadpcm-stereo.pcm', import.meta.url))
    )
    const context = project(
      {
        'RP/entity/hero.json': {
          'minecraft:client_entity': { description: { sound_effects: { step: 'hero.step' } } }
        },
        'RP/sounds/sound_definitions.json': {
          sound_definitions: { 'hero.step': { sounds: ['sounds/step'] } }
        }
      },
      ['RP/sounds/step.fsb']
    )
    const resolved = await resolveAnimationSounds(context, animation({ 0: { effect: 'step' } }), [
      'RP/entity/hero.json'
    ])
    const { elements, options } = audioHarness()
    options.readBytes.mockResolvedValueOnce(source)
    const player = createAnimationSoundPlayer(resolved.sounds, options)
    player.play('step', {})
    await flush()
    expect(elements[0]?.play).toHaveBeenCalledOnce()
    const blob = options.createUrl.mock.calls[0]![0]
    expect(blob.type).toBe('audio/wav')
    expect(new Uint8Array(await blob.arrayBuffer()).subarray(44)).toEqual(expected)
    player.dispose()
  })

  it('reports unsupported FSB codecs without starting an audio voice', async () => {
    const { elements, options, sounds } = audioHarness([
      { path: 'step.fsb', weight: 1, volume: 1, pitch: 1 }
    ])
    options.readBytes.mockResolvedValueOnce(makeFsb({ codec: 15 }))
    const player = createAnimationSoundPlayer(sounds, options)
    player.play('step', {})
    await flush()
    expect(options.onError).toHaveBeenCalledWith(expect.stringContaining('Vorbis'))
    expect(elements).toEqual([])
    expect(options.createUrl).not.toHaveBeenCalled()
    player.dispose()
  })

  it('releases a voice when its native media decoder fails', async () => {
    const { elements, options, sounds } = audioHarness()
    const player = createAnimationSoundPlayer(sounds, options)
    player.play('step', {})
    await flush()
    elements[0]?.onerror?.()
    expect(options.onError).toHaveBeenCalledWith(expect.stringContaining('Could not decode'))
    expect(options.revokeUrl).toHaveBeenCalledOnce()
    player.dispose()
  })

  it('caps the number of concurrent voices', async () => {
    const { elements, options, sounds } = audioHarness()
    const player = createAnimationSoundPlayer(sounds, options)
    for (let index = 0; index < 33; index++) {
      player.play('step', {})
      await flush()
    }
    expect(elements[0]?.pause).toHaveBeenCalledOnce()
    expect(elements[1]?.pause).not.toHaveBeenCalled()
    player.dispose()
    expect(options.revokeUrl).toHaveBeenCalledTimes(33)
  })
})
