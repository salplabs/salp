import overbiteAnimations from '../../content/guides/custom-mob/pack/RP/animations/overbite.animation.json'
import overbiteModel from '../../content/guides/custom-mob/pack/RP/models/entity/overbite.geo.json'
import overbiteTexture from '../../content/guides/custom-mob/pack/RP/textures/entity/overbite.png'
import lullBreath from '../../content/guides/custom-particles/pack/RP/particles/lull_breath.particle.json'
import sporeTexture from '../../content/guides/custom-particles/pack/RP/textures/particle/lull_breath_ember.png'
import { mergePatch } from '../scenes/mergePatch'
import type { StageModel } from '../scenes/modelStage'
import buckle from './mobs/buckle.json'
import buckleTexture from './mobs/buckle.png'
import lull from './mobs/lull.json'
import lullTexture from './mobs/lull.png'

/** The breath that the custom particles guide builds, but the Lull never runs out of it. */
const breath = mergePatch(lullBreath, {
  particle_effect: {
    components: {
      'minecraft:emitter_lifetime_once': null,
      'minecraft:emitter_lifetime_looping': { active_time: 3600 }
    }
  }
})

/** The mob that the custom mob guide builds, from that guide's pack. */
const overbite = {
  geometry: overbiteModel['minecraft:geometry'][0]!,
  texture: overbiteTexture.src,
  anchor: 13
}

export const MOBS = {
  lull: {
    ...lull,
    texture: lullTexture.src,
    anchor: 36,
    // Just under the lily pad, which floats.
    waterline: 35.5,
    effect: { versions: [breath], texture: sporeTexture.src, bone: 'blossom', y: 1 },
    pose(bones, { gaze = 0 }) {
      for (const petal of ['blossom', 'petals']) bones.get(petal)!.rotation.y = gaze
      bones.get('head')!.rotation.y += gaze * 0.35
    }
  },
  overbite: { ...overbite, clip: overbiteAnimations.animations['animation.overbite.bite'] },
  /** The same mob for the scroll story, which paints it and makes it walk. */
  walker: {
    ...overbite,
    clip: overbiteAnimations.animations['animation.overbite.walk'],
    paintable: true
  },
  buckle: { ...buckle, texture: buckleTexture.src, anchor: 7 }
} satisfies Record<string, StageModel>
export type MobName = keyof typeof MOBS
