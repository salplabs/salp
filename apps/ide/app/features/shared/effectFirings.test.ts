import { describe, expect, it } from 'vite-plus/test'
import { findParticleUsers } from './effectFirings'

const files: Record<string, unknown> = {
  'RP/entity/imp.entity.json': {
    'minecraft:client_entity': {
      description: {
        identifier: 'demo:imp',
        particle_effects: { puff: 'demo:smoke', spark: 'demo:spark' },
        animations: { cast: 'animation.imp.cast', main: 'controller.animation.imp.main' },
        scripts: { animate: ['main'] }
      }
    }
  },
  'RP/animations/imp.json': {
    animations: {
      'animation.imp.cast': {
        particle_effects: {
          '0.25': [{ effect: 'puff', locator: 'hand' }, { effect: 'spark' }],
          '1.0': { effect: 'puff' }
        }
      }
    }
  },
  'RP/animation_controllers/imp.json': {
    animation_controllers: {
      'controller.animation.imp.main': {
        states: { default: { animations: ['cast'], particle_effects: [{ effect: 'puff' }] } }
      }
    }
  }
}
const context = {
  readText: async (path: string) => JSON.stringify(files[path]),
  parseJsonc: async (text: string) => JSON.parse(text),
  requestLightningFindMultiple: async ({ matches }: { matches: string[] }) =>
    matches[0] === 'demo:smoke' ? ['RP/entity/imp.entity.json'] : [],
  requestLightningFind: async ({ fileType }: { fileType: string }) =>
    fileType === 'clientAnimation'
      ? ['RP/animations/imp.json']
      : fileType === 'clientAnimationController'
        ? ['RP/animation_controllers/imp.json']
        : []
}

describe('entities that use a particle', () => {
  it('lists the keyframes and controller states that fire it', async () => {
    expect(await findParticleUsers(context, 'demo:smoke')).toEqual([
      {
        path: 'RP/entity/imp.entity.json',
        identifier: 'demo:imp',
        firings: [
          { from: 'clip', id: 'animation.imp.cast', name: 'cast', time: 0.25, locator: 'hand' },
          { from: 'clip', id: 'animation.imp.cast', name: 'cast', time: 1, locator: null },
          {
            from: 'controller',
            id: 'controller.animation.imp.main',
            name: 'main',
            state: 'default',
            locator: null
          }
        ]
      }
    ])
  })
  it('answers nothing for an effect no entity names', async () => {
    expect(await findParticleUsers(context, 'demo:other')).toEqual([])
  })
})
