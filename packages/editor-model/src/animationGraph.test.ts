import { describe, expect, it } from 'vite-plus/test'
import {
  editGraphKeyframe,
  graphKeyframes,
  graphValueRange,
  setGraphKeyframeAxis
} from './animationGraph'
import type { AnimationClip } from './animationEditor'

const clip = (): AnimationClip => ({
  bones: {
    head: {
      rotation: {
        '0.5': [10, 'math.sin(q.anim_time)', 0],
        '0.0': [0, 0, 0],
        '1.0': { pre: [1, 2, 3], post: [4, 5, 6] }
      },
      scale: { '0.0': 2 }
    }
  }
})

describe('graphKeyframes', () => {
  it('returns sorted keys with editability', () => {
    expect(graphKeyframes(clip(), 'head', 'rotation')).toEqual([
      { time: 0, value: [0, 0, 0], editable: true },
      { time: 0.5, value: [10, null, 0], editable: false },
      { time: 1, value: [4, 5, 6], editable: false }
    ])
    expect(graphKeyframes(clip(), 'head', 'scale')).toEqual([
      { time: 0, value: [2, 2, 2], editable: true }
    ])
    expect(graphKeyframes(clip(), 'missing', 'position')).toEqual([])
  })
})

describe('setGraphKeyframeAxis', () => {
  it('updates one axis of a plain key', () => {
    const next = setGraphKeyframeAxis(clip(), 'head', 'scale', 0, 1, 3.123456)
    expect(graphKeyframes(next, 'head', 'scale')[0]?.value).toEqual([2, 3.1235, 2])
  })

  it('leaves Molang and pre/post keys alone', () => {
    const source = clip()
    expect(setGraphKeyframeAxis(source, 'head', 'rotation', 0.5, 0, 99)).toBe(source)
    expect(setGraphKeyframeAxis(source, 'head', 'rotation', 1, 0, 99)).toBe(source)
  })
})

describe('graphValueRange', () => {
  it('pads ranges and handles flat or empty input', () => {
    expect(graphValueRange([0, 10])).toEqual({ min: -1.2, max: 11.2 })
    expect(graphValueRange([5, 5])).toEqual({ min: 4, max: 6 })
    expect(graphValueRange([null])).toEqual({ min: -1, max: 1 })
  })
})

describe('graph retiming', () => {
  it('moves only the selected channel while preserving Molang and pre/post data', () => {
    const source = clip()
    for (const time of [0.5, 1]) {
      const result = editGraphKeyframe(source, 'head', 'rotation', { from: time, to: 0.75 })
      expect(result.error).toBeNull()
      expect((result.clip.bones.head!.rotation as Record<string, unknown>)['0.75']).toEqual(
        (source.bones.head!.rotation as Record<string, unknown>)[String(time === 1 ? '1.0' : time)]
      )
      expect(result.clip.bones.head!.scale).toEqual(source.bones.head!.scale)
    }
  })

  it('rejects destination collisions before changing either time or value', () => {
    const source = clip()
    const result = editGraphKeyframe(source, 'head', 'rotation', {
      from: 0,
      to: 0.5,
      axis: 0,
      value: 99
    })
    expect(result.clip).toBe(source)
    expect(result.error).toContain('already exists')
  })

  it('retimes and changes one value in a single immutable edit', () => {
    const source = clip()
    const result = editGraphKeyframe(source, 'head', 'rotation', {
      from: 0,
      to: 0.25,
      axis: 1,
      value: 8
    })
    expect((result.clip.bones.head!.rotation as Record<string, unknown>)['0.25']).toEqual([0, 8, 0])
    expect((source.bones.head!.rotation as Record<string, unknown>)['0.0']).toEqual([0, 0, 0])
  })

  it('preserves authored timestamp precision during value-only edits', () => {
    const source: AnimationClip = { bones: { root: { position: { '0.123456': [1, 2, 3] } } } }
    const result = editGraphKeyframe(source, 'root', 'position', {
      from: 0.123456,
      to: 0.123456,
      axis: 0,
      value: 4
    })
    expect(result.clip.bones.root!.position).toEqual({ '0.123456': [4, 2, 3] })
  })
})
