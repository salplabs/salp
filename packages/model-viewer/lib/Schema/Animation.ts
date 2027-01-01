import type { VersionedMolangExpression } from '@salplabs/molang/json'

export type AnimationExpression = string | VersionedMolangExpression
type ChannelValue = number | AnimationExpression
type ChannelVector = [ChannelValue, ChannelValue, ChannelValue]

export interface IAnimations {
  format_version: string
  animations: {
    [animationID: string]: Partial<ISingleAnimation>
  }
}

export interface ISingleAnimation {
  loop?: boolean | 'hold_on_last_frame'
  animation_length?: number
  start_delay?: AnimationExpression // Molang; evaluated once when the animation starts
  loop_delay?: AnimationExpression // Molang; evaluated after each loop
  anim_time_update?: AnimationExpression //MoLang; default: "query.anim_time + query.delta_time"
  blend_weight?: ChannelValue //MoLang or a numeric preview value
  override_previous_animation?: boolean
  bones?: {
    [boneName: string]: Partial<IBoneAnim>
  }
  sound_effects?: ITimestamp<ISoundEffect>
  particle_effects?: ITimestamp<IParticleEffect>
  timeline?: ITimestamp<AnimationExpression>
}

export interface ITimestamp<T> {
  [timeStamp: string]: T | T[]
}

export interface ISoundEffect {
  effect?: string
  pre_effect_script?: AnimationExpression
}

export interface IParticleEffect {
  effect?: string
  locator?: string
  pre_effect_script?: AnimationExpression
  bind_to_actor?: boolean
}

export interface IBoneAnim {
  position?: TBoneModifier
  rotation?: TBoneModifier
  scale?: TBoneModifier
  /** Bedrock bone-relative space, e.g. `{ rotation: "entity" }`. */
  relative_to?: { rotation?: string }
}

export type TBoneModifier =
  | AnimationExpression
  | number
  | ChannelVector
  | ITimestamp<TTimestampEntry>
export type TTimestampEntry =
  | [number, number, number]
  | [string, string, string]
  | ChannelValue[]
  | number
  | AnimationExpression
  | {
      lerp_mode?: 'linear' | 'catmullrom'
      pre?: ChannelValue | ChannelValue[]
      post?: ChannelValue | ChannelValue[]
    }
