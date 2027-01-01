import type { VersionedMolangExpression } from '@salplabs/molang/json'

type AnimationExpression = string | VersionedMolangExpression
type ChannelValue = number | AnimationExpression
type ChannelVector = [ChannelValue, ChannelValue, ChannelValue]

export const EFFECT_TRACKS = { particle: 'particle_effects', sound: 'sound_effects' } as const
export const ANIMATION_EVENT_TRACK_NAMES = [
  EFFECT_TRACKS.particle,
  EFFECT_TRACKS.sound,
  'timeline'
] as const
export type AnimationEventTrackName = (typeof ANIMATION_EVENT_TRACK_NAMES)[number]

export function isEventTrack(value: unknown): value is AnimationEventTrackName {
  return (
    typeof value === 'string' && (ANIMATION_EVENT_TRACK_NAMES as readonly string[]).includes(value)
  )
}

type EventPayload = {
  [EFFECT_TRACKS.particle]: IParticleEffect
  [EFFECT_TRACKS.sound]: ISoundEffect
  timeline: AnimationExpression
}

export type ISingleAnimation = {
  [Name in AnimationEventTrackName]?: ITimestamp<EventPayload[Name]>
} & {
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

interface IBoneAnim {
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
