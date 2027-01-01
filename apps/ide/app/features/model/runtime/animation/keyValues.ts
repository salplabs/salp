import { createSignal } from '@solidjs/signals'
import {
  convertBoneKeyframeChannelFormat,
  getBoneKeyframeChannelDetail,
  getBoneKeyframeSideDetail,
  removeBoneKeyframeChannelAt,
  setBoneKeyframeChannelRaw,
  setBoneKeyframeChannelSide,
  setBoneKeyframeChannelValue,
  type AnimationClip,
  type AnimationKeyframeFormat,
  type AnimationKeyframeSide,
  type AnimationKeyframeValue,
  type AnimationSimpleValue,
  type AnimationTransformChannel,
  type AnimationVec3
} from '@salplabs/editor-model'
import type {
  ModelAnimationBindingOptions,
  PendingKeyframeFormatConversion
} from '../../modelAnimationBindingTypes'
import type { EditedAnimation } from './animationDocument'
import type { KeySelection } from './keySelection'
import type { Seeking } from './seeking'

/** A number, or the Molang text that the user typed. */
function componentOf(text: string) {
  const value = Number(text)
  return Number.isFinite(value) ? value : text
}

const restValue = (channel: AnimationTransformChannel): AnimationVec3 =>
  channel === 'scale' ? [1, 1, 1] : [0, 0, 0]

/** A vector typed as JSON, or the text as Molang. */
function parseKeySide(text: string): unknown {
  if (!text.startsWith('[')) return text
  try {
    const value: unknown = JSON.parse(text)
    return Array.isArray(value) && value.length >= 3 ? value : text
  } catch {
    return text
  }
}

/** Edits what the selected key holds. */
export function createKeyValues(
  {
    selectedBoneName,
    selectedAnimation,
    isElementLocked,
    animationDocument,
    setAnimateStatus,
    emitState
  }: Pick<
    ModelAnimationBindingOptions,
    | 'selectedBoneName'
    | 'selectedAnimation'
    | 'isElementLocked'
    | 'animationDocument'
    | 'setAnimateStatus'
    | 'emitState'
  >,
  { keys, seeking, animation }: { keys: KeySelection; seeking: Seeking; animation: EditedAnimation }
) {
  /** A change of the format that loses values, until the user confirms it. */
  const [pendingConversion, setPendingConversion] =
    createSignal<PendingKeyframeFormatConversion | null>(null)

  /** Changes the selected key, unless its bone is locked. */
  function editKey(
    edit: (clip: AnimationClip, bone: string, time: number) => AnimationClip | null
  ) {
    const selected = animation.selected()
    const { bone, time } = keys.target
    if (!selected || !bone || time == null || isElementLocked(bone)) return
    const next = edit(selected.clip, bone, time)
    if (!next || next === selected.clip) return
    animation.replaceClip(selected.id, next)
    seeking.seek(time)
    emitState()
  }

  function setValue(channel: AnimationTransformChannel, value: AnimationSimpleValue) {
    editKey((clip, bone, time) =>
      setBoneKeyframeChannelValue(clip, bone, time, channel, value, { materializeStart: true })
    )
  }

  function convert({ animationId, bone, time, channel, format }: PendingKeyframeFormatConversion) {
    const clip = animationDocument()?.animations[animationId]
    if (!clip) return
    const isSelected = selectedAnimation() === animationId
    const result = convertBoneKeyframeChannelFormat(clip, bone, time, channel, format)
    if (result.blockedReason) {
      if (isSelected) keys.setFormatWarning(result.blockedReason)
      return
    }
    if (result.changed) animation.replaceClip(animationId, result.clip)
    if (isSelected) {
      keys.setFormat(format)
      keys.setFormatWarning(null)
      if (result.changed) seeking.seek(time)
    }
    if (result.changed) emitState()
  }

  return {
    pendingConversion,

    removeChannel() {
      const selected = animation.selected()
      const { bone, time } = keys.target
      if (!selected || !bone || time == null || isElementLocked(bone)) return
      const next = removeBoneKeyframeChannelAt(selected.clip, bone, time, keys.channel())
      if (next === selected.clip) {
        setAnimateStatus('The selected channel is locked, malformed, or opaque.')
        return
      }
      animation.replaceClip(selected.id, next)
      keys.setMarker(null)
      keys.setTime(null)
      emitState()
    },

    selectFormat(format: AnimationKeyframeFormat) {
      const detail = keys.channelDetail()
      if (!detail || detail.kind === 'missing') {
        keys.setFormat(format)
        keys.setFormatWarning(null)
        return
      }
      if (detail.format === format) return
      const selected = animation.selected()
      const { bone, time } = keys.target
      if (!selected || !bone || time == null) return
      const channel = keys.channel()
      const { blockedReason, destructive } = convertBoneKeyframeChannelFormat(
        selected.clip,
        bone,
        time,
        channel,
        format
      )
      if (blockedReason) {
        keys.setFormatWarning(blockedReason)
        return
      }
      const conversion = { animationId: selected.id, bone, time, channel, format }
      if (destructive) setPendingConversion(conversion)
      else convert(conversion)
    },

    confirmConversion() {
      const conversion = pendingConversion()
      if (!conversion) return
      setPendingConversion(null)
      convert(conversion)
    },

    cancelConversion: () => void setPendingConversion(null),

    setAxis(channel: AnimationTransformChannel, axis: 0 | 1 | 2, raw: string) {
      const text = raw.trim()
      if (!text) return
      const value: AnimationVec3 = [...(keys.sideDetail()?.components ?? restValue(channel))]
      value[axis] = componentOf(text)
      setValue(channel, value)
    },

    setMolang(channel: AnimationTransformChannel, raw: string) {
      const text = raw.trim()
      if (text) setValue(channel, text)
    },

    setSideAxis(
      channel: AnimationTransformChannel,
      side: AnimationKeyframeSide,
      axis: 0 | 1 | 2,
      raw: string
    ) {
      const text = raw.trim()
      if (!text) return
      editKey((clip, bone, time) => {
        const detail = getBoneKeyframeSideDetail(clip, bone, time, channel, side)
        if (detail.kind === 'opaque') return null
        const value: AnimationVec3 = [...(detail.components ?? restValue(channel))]
        value[axis] = componentOf(text)
        return setBoneKeyframeChannelSide(clip, bone, time, channel, side, value, {
          materializeStart: true
        })
      })
    },

    setSideMolang(channel: AnimationTransformChannel, side: AnimationKeyframeSide, raw: string) {
      editKey((clip, bone, time) =>
        getBoneKeyframeSideDetail(clip, bone, time, channel, side).kind === 'opaque'
          ? null
          : setBoneKeyframeChannelSide(clip, bone, time, channel, side, raw.trim() || null, {
              materializeStart: true
            })
      )
    },

    setObjectField(
      channel: AnimationTransformChannel,
      field: 'lerp_mode' | 'pre' | 'post',
      raw: string
    ) {
      editKey((clip, bone, time) => {
        const detail = getBoneKeyframeChannelDetail(clip, bone, time)[channel]
        const value: Record<string, unknown> = { ...detail.object?.raw }
        if (field !== 'lerp_mode') value[field] = parseKeySide(raw.trim())
        else if (raw) value.lerp_mode = raw
        else delete value.lerp_mode
        return setBoneKeyframeChannelRaw(
          clip,
          bone,
          time,
          channel,
          value as AnimationKeyframeValue,
          { materializeStart: true }
        )
      })
    },

    /** What the rotation of the bone is relative to, as JSON. */
    setBoneRelativeTo(raw: string) {
      const selected = animation.selected()
      const name = selectedBoneName()
      if (!selected || !name || isElementLocked(name)) return
      const bone = selected.clip.bones[name]
      if (!bone) return
      const text = raw.trim()
      const extras = { ...bone.extras }
      if (!text) delete extras.relative_to
      else {
        try {
          const value: unknown = JSON.parse(text)
          if (!value || typeof value !== 'object' || Array.isArray(value)) {
            setAnimateStatus(
              'relative_to must be a JSON object, for example {"rotation":"entity"}.'
            )
            return
          }
          extras.relative_to = value
        } catch {
          setAnimateStatus('relative_to must be valid JSON.')
          return
        }
      }
      animation.replaceClip(selected.id, {
        ...selected.clip,
        bones: {
          ...selected.clip.bones,
          [name]: { ...bone, extras: Object.keys(extras).length ? extras : undefined }
        }
      })
      emitState()
    }
  }
}
export type KeyValues = ReturnType<typeof createKeyValues>
