import {
  bonesKeyedAt,
  keyframeTimesFromClip,
  neighboringKeyframeTimes,
  type AnimationDocument
} from '@salplabs/editor-model'
import type { ModelAnimationPreviewViewer, OnionMode } from './modelAnimationBindingTypes'

type OverlayState = {
  viewer: ModelAnimationPreviewViewer | null
  id: string | null
  clip: AnimationDocument['animations'][string] | null | undefined
  active: boolean
  selectedTime: number | null
  time: number
  enabled: boolean
  mode: OnionMode
  opacity: number
  keyedBonesOnly: boolean
}

/** Publish highlights and onion layers only when their effective state changes. */
export function createAnimationOverlayController(read: () => OverlayState) {
  let lastOnionSignature = ''
  function refresh() {
    const { viewer, id, clip, active, selectedTime, time, enabled, mode, opacity, keyedBonesOnly } =
      read()
    if (!viewer || !id || !clip || !active) {
      lastOnionSignature = ''
      viewer?.setOnionSkin?.(null)
      viewer?.setKeyframeBoneHighlights?.(null)
      return
    }

    const keyed = selectedTime != null ? bonesKeyedAt(clip, selectedTime) : []
    viewer.setKeyframeBoneHighlights?.(keyed.length > 0 ? keyed : null)

    if (!enabled) {
      if (lastOnionSignature !== 'off') {
        lastOnionSignature = 'off'
        viewer.setOnionSkin?.(null)
      }
      return
    }

    const times = keyframeTimesFromClip(clip)
    const focus = selectedTime ?? time
    const { previous, next } = neighboringKeyframeTimes(times, focus)
    const layers: { time: number; color?: number; opacity?: number }[] = []
    if (mode === 'previous' || mode === 'neighbors' || mode === 'neighbors_rest') {
      if (previous != null) layers.push({ time: previous, color: 0x38bdf8, opacity })
    }
    if (mode === 'neighbors' || mode === 'neighbors_rest') {
      if (next != null) layers.push({ time: next, color: 0xa78bfa, opacity })
    }
    if (mode === 'neighbors_rest' && previous == null && focus > 1e-4) {
      layers.push({ time: 0, color: 0x94a3b8, opacity })
    }

    let boneFilter: string[] | null = null
    if (keyedBonesOnly && selectedTime != null) {
      const names = new Set<string>()
      for (const layer of layers) {
        for (const n of bonesKeyedAt(clip, layer.time)) names.add(n)
        for (const n of bonesKeyedAt(clip, selectedTime)) names.add(n)
      }
      boneFilter = [...names]
    }

    const signature = [
      id,
      mode,
      opacity,
      keyedBonesOnly ? 'keyed' : 'all',
      layers.map(layer => layer.time.toFixed(4)).join(','),
      (boneFilter ?? []).join(',')
    ].join('|')
    if (signature === lastOnionSignature) return
    lastOnionSignature = signature

    viewer.setOnionSkin?.(layers.length > 0 ? { animationId: id, layers, bones: boneFilter } : null)
  }

  return {
    refresh,
    reset: () => {
      lastOnionSignature = ''
    }
  }
}
