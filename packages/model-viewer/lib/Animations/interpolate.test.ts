import { describe, expect, it } from 'vite-plus/test'
import { Molang } from '@salpland/molang'
import type { TBoneModifier } from '../Schema/Animation'
import { compileBoneModifier, evaluateVec3, sampleCompiledChannel } from './interpolate'

const identity = (expr: string) => Number(expr) || 0

/** Compile `channel` and sample it at `time`, which `query.anim_time` reads. */
function sample(channel: unknown, time: number) {
  const env = { this: 0, query: { anim_time: time } }
  const molang = new Molang(env as never)
  const compiled = compileBoneModifier(channel as TBoneModifier, expr => molang.compile(expr))!
  return sampleCompiledChannel(compiled, time, env as never, [0, 0, 0], false, 0, [0, 0, 0])
}

describe('animation interpolate', () => {
  it('evaluates versioned scalar, vector and pre/post keyframes', () => {
    const wrapped = (expression: string) => ({ expression, version: 12 })
    expect(evaluateVec3(wrapped('2'), identity)).toEqual([2, 2, 2])
    expect(evaluateVec3([wrapped('1'), 2, wrapped('3')], identity)).toEqual([1, 2, 3])
    const channel = {
      '0': wrapped('2'),
      '1': { pre: [wrapped('4'), wrapped('6'), wrapped('8')], post: wrapped('10') }
    }
    expect(sample(channel, 0.5)).toEqual([3, 4, 5])
    expect(sample(channel, 1)).toEqual([10, 10, 10])
  })
  it('lerps linear vector keys', () => {
    const channel = {
      '0.0': [0, 0, 0] as [number, number, number],
      '1.0': [10, 20, 30] as [number, number, number]
    }
    expect(sample(channel, 0.5)).toEqual([5, 10, 15])
  })

  it('uses the first authored key before its timestamp for Bedrock compatibility', () => {
    const channel = {
      '0.5': [7, 8, 9] as [number, number, number]
    }
    expect(sample(channel, 0)).toEqual([7, 8, 9])
    expect(sample(channel, 0.25)).toEqual([7, 8, 9])
  })

  it('holds step keys until the next stamp', () => {
    const channel = {
      '0.0': [0, 0, 0] as [number, number, number],
      '1.0': { pre: [0, 0, 0], post: [10, 0, 0] }
    }
    expect(sample(channel, 0.5)).toEqual([0, 0, 0])
    expect(sample(channel, 1.0)).toEqual([10, 0, 0])
  })

  it('lerps linear object keys that only define post', () => {
    const channel = {
      '0.0': [0, 0, 0] as [number, number, number],
      '1.0': { post: [10, 0, 0] }
    }
    expect(sample(channel, 0.5)).toEqual([5, 0, 0])
  })

  it('uses pre for the incoming segment and post at the exact key', () => {
    const channel = {
      '0.0': [5, 0, 0] as [number, number, number],
      '1.0': { pre: [0, 0, 0], post: [10, 0, 0] }
    }
    expect(sample(channel, 0.5)).toEqual([2.5, 0, 0])
    expect(sample(channel, 1)).toEqual([10, 0, 0])
  })

  it('treats scalar and scalar-Molang timestamp keys as uniform transforms', () => {
    expect(sample({ '0.0': 1, '1.0': 3 }, 0.5)).toEqual([2, 2, 2])
    const molang = sample({ '0.0': 'query.anim_time', '1.0': 'query.anim_time + 2' }, 0.5)
    expect(molang).toEqual([1.5, 1.5, 1.5])
  })

  it('samples catmullrom between keys', () => {
    const channel = {
      '0.0': [0, 0, 0] as [number, number, number],
      '1.0': { lerp_mode: 'catmullrom' as const, post: [10, 0, 0] },
      '2.0': [10, 0, 0] as [number, number, number]
    }
    const mid = sample(channel, 0.5)
    expect(mid[0]).toBeGreaterThan(0)
    expect(mid[0]).toBeLessThan(10)
    expect(sample(channel, 1.5)[0]).toBeGreaterThanOrEqual(10)
  })
})
