import { Molang } from '@salpland/molang'

export type AnimationPreviewQueryEnv = {
  query: {
    anim_time: () => number
    delta_time: () => number
    life_time: () => number
    ground_speed: () => number
    modified_distance_moved: () => number
  }
}

/** Minimal Molang query env for animation keyframe inspector previews. */
export function createAnimationPreviewQueryEnv(animTime: number): AnimationPreviewQueryEnv {
  return {
    query: {
      anim_time: () => animTime,
      delta_time: () => 0,
      life_time: () => animTime,
      ground_speed: () => 0,
      modified_distance_moved: () => 0
    }
  }
}

/** Molang executor wired to {@link createAnimationPreviewQueryEnv}. */
export function createAnimationPreviewExecutor(animTime: number) {
  const molang = new Molang(createAnimationPreviewQueryEnv(animTime), { useCache: true })
  return (expr: string) => molang.execute(expr)
}

export { evaluateVec3, type Vec3 } from '../Animations/interpolate'
