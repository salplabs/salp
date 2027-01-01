import { onTexts } from '@salplabs/json-source/testing'
import { describe, expect, it } from 'vite-plus/test'
import { readParticleCurveShape, sampleParticleCurve } from '@salplabs/particle-renderer/core'
import {
  addParticleGraphKey,
  linkParticleGraphKey,
  moveParticleGraphKey,
  particleCurveTargets,
  particleGraphKeyFixed,
  particleTargetCurve,
  particleTargetCurveEdit,
  particleTargetSharedWith,
  readParticleGraphCurve,
  removeParticleGraphKey,
  retypeParticleGraphCurve,
  sampleParticleGraphCurve,
  setParticleGraphSlope,
  writeParticleGraphCurve,
  type ParticleGraphCurve
} from './curveGraph'
import * as effectEdits from './effectEdits'

const { applyParticleEffectEdit } = onTexts(effectEdits)

const LINEAR = { type: 'linear', nodes: [0, 1, 0.5, 0] }
const SMOOTH = { type: 'catmull_rom', nodes: [0, 0, 1, 0.6, 0, 0] }
const BEZIER = { type: 'bezier', nodes: [0, 1, 1, 0] }
const CHAIN = {
  type: 'bezier_chain',
  nodes: {
    '0.0': { value: 0, slope: 2 },
    '0.3': { value: 1, left_slope: 0, right_slope: -1 },
    '1.0': { value: 0, slope: 0 }
  }
}
const read = (raw: unknown) => readParticleGraphCurve(raw)!
const AT = Array.from({ length: 41 }, (_, index) => index / 40)
const sameShape = (left: ParticleGraphCurve, right: ParticleGraphCurve) => {
  for (const at of AT)
    expect(sampleParticleGraphCurve(left, at)).toBeCloseTo(sampleParticleGraphCurve(right, at), 3)
}

describe('graph curves', () => {
  it.each([LINEAR, SMOOTH, BEZIER, CHAIN])('round-trips $type', raw => {
    expect(writeParticleGraphCurve(read(raw))).toEqual(raw)
  })
  it.each([LINEAR, SMOOTH, BEZIER, CHAIN])('shows $type as the game plays it', raw => {
    for (const at of AT)
      expect(sampleParticleGraphCurve(read(raw), at)).toBeCloseTo(
        sampleParticleCurve(readParticleCurveShape(raw)!, at)
      )
  })
  it.each([LINEAR, SMOOTH])('turns $type into bezier without changing its shape', raw => {
    const bezier = retypeParticleGraphCurve(read(raw), 'bezier')
    sameShape(bezier, read(raw))
    sameShape(read(writeParticleGraphCurve(bezier)), read(raw))
  })
  it('adds a key without changing the shape', () => {
    for (const raw of [LINEAR, SMOOTH, BEZIER, CHAIN]) {
      const added = addParticleGraphKey(read(raw), 0.42)
      expect(added.keys.length).toBe(read(raw).keys.length + 1)
      sameShape(added, read(raw))
    }
  })
  it('keeps keys between their neighbours and the ends at birth and death', () => {
    const chain = read(CHAIN)
    expect(moveParticleGraphKey(chain, 1, { time: 2 }).keys[1]!.time).toBeLessThan(1)
    expect(moveParticleGraphKey(chain, 0, { time: 0.2, value: 3 }).keys[0]).toMatchObject({
      time: 0,
      value: 3
    })
    // Evenly spaced types have no free positions.
    expect(particleGraphKeyFixed(read(LINEAR), 1)).toBe(true)
    expect(particleGraphKeyFixed(chain, 1)).toBe(false)
  })
  it('turns both handles of a linked key and one of a parted key', () => {
    expect(linkParticleGraphKey(read(CHAIN), 1).keys[1]).toMatchObject({ left: -0.5, right: -0.5 })
    expect(setParticleGraphSlope(read(CHAIN), 1, 'left', 2, true).keys[1]).toMatchObject({
      left: 2,
      right: 2
    })
    expect(setParticleGraphSlope(read(CHAIN), 1, 'left', 2, false).keys[1]).toMatchObject({
      left: 2,
      right: -1
    })
  })
  it('refuses ambiguous numeric timestamps before graph edits can collapse them', () => {
    expect(
      readParticleGraphCurve({
        type: 'bezier_chain',
        nodes: { '0.0': 0, '0.5': 1, '0.50': 2, '1.0': 0 }
      })
    ).toBeNull()
  })
  it('never removes the ends', () => {
    expect(removeParticleGraphKey(read(CHAIN), 0)).toEqual(read(CHAIN))
    expect(removeParticleGraphKey(read(CHAIN), 1).keys.length).toBe(2)
  })
  it('refuses what one dot per key cannot show', () => {
    expect(readParticleGraphCurve({ type: 'linear', nodes: ['v.a', 1] })).toBeNull()
    expect(
      readParticleGraphCurve({
        type: 'bezier_chain',
        nodes: { '0': { left_value: 0, right_value: 1, slope: 0 }, '1': { value: 0, slope: 0 } }
      })
    ).toBeNull()
  })
})

const effect = (components: object, curves?: object) => ({
  particle_effect: { ...(curves ? { curves } : {}), components }
})
const RAMP = 'math.lerp(1, 0, v.particle_age / v.particle_lifetime)'
const apply = (source: object, index: number, next: ParticleGraphCurve) =>
  JSON.parse(
    applyParticleEffectEdit(
      JSON.stringify(source),
      particleTargetCurveEdit(
        source as Record<string, unknown>,
        particleCurveTargets(source as Record<string, unknown>)[index]!,
        next
      )
    )!
  )

describe('curve targets', () => {
  it('lists what changes over life, joining axes that share a value', () => {
    const source = effect(
      {
        'minecraft:particle_appearance_billboard': { size: [RAMP, RAMP] },
        'minecraft:particle_motion_dynamic': {
          linear_acceleration: [0, RAMP, 0],
          linear_drag_coefficient: 2
        }
      },
      { 'variable.other': { ...LINEAR, input: 'v.emitter_age', horizontal_range: 5 } }
    )
    expect(
      particleCurveTargets(source).map(({ label, pointers, curve, overLife }) => [
        label,
        pointers.length,
        curve,
        overLife
      ])
    ).toEqual([
      ['Size', 2, null, true],
      ['Acceleration Y', 1, null, true],
      ['other', 0, 'variable.other', false]
    ])
  })
  it('gives a ramp a curve the first time it bends', () => {
    const source = effect({ 'minecraft:particle_appearance_billboard': { size: [RAMP, RAMP] } })
    const target = particleCurveTargets(source)[0]!
    const bent = addParticleGraphKey(particleTargetCurve(source, target)!, 0.5)
    const next = apply(source, 0, moveParticleGraphKey(bent, 1, { value: 2 }))
    expect(next.particle_effect.components['minecraft:particle_appearance_billboard'].size).toEqual(
      ['variable.size', 'variable.size']
    )
    expect(next.particle_effect.curves['variable.size'].nodes['0.5'].value).toBe(2)
    expect(particleCurveTargets(next)).toMatchObject([{ label: 'Size', curve: 'variable.size' }])
  })
  it('names a new curve after no variable a script uses', () => {
    const source = effect({
      'minecraft:particle_initialization': { per_render_expression: 'v.size = 3;' },
      'minecraft:particle_appearance_billboard': { size: [RAMP, RAMP] }
    })
    const target = particleCurveTargets(source)[0]!
    const next = apply(source, 0, addParticleGraphKey(particleTargetCurve(source, target)!, 0.5))
    expect(Object.keys(next.particle_effect.curves)).toEqual(['variable.size_2'])
  })
  it('gives a bent ramp from a birth script a random that holds still', () => {
    const source = effect({
      'minecraft:particle_initialization': { creation_expression: 'v.start = math.random(1, 2);' },
      'minecraft:particle_appearance_billboard': {
        size: [`v.start * (1 - v.particle_age / v.particle_lifetime)`, 1]
      }
    })
    const target = particleCurveTargets(source)[0]!
    const next = apply(source, 0, addParticleGraphKey(particleTargetCurve(source, target)!, 0.5))
    const [size] = next.particle_effect.components['minecraft:particle_appearance_billboard'].size
    expect(size).toMatch(/particle_random_1/)
    expect(size).not.toMatch(/math\.random/)
  })
  it('lists the other curves when one entry is null', () => {
    const source = effect({}, { 'variable.fade': null, 'variable.valid': CHAIN })
    const targets = particleCurveTargets(source)
    const valid = targets.find(target => target.curve === 'variable.valid')!
    expect(particleTargetCurve(source, valid)).toEqual(read(CHAIN))
  })

  it('edits the exact point of a chain even when two timestamps are nearly equal', () => {
    const nodes = {
      '0.0': { value: 0, slope: 0 },
      '0.5000001': { value: 1, slope: -1 },
      '0.5000002': { value: 2, slope: 1 },
      '1.0': { value: 0, slope: 0 }
    }
    const source = effect({}, { 'variable.a': { type: 'bezier_chain', input: 'v.age', nodes } })
    const curve = particleTargetCurve(source, particleCurveTargets(source)[0]!)!
    const next = apply(source, 0, moveParticleGraphKey(curve, 2, { value: 3 }))
    expect(next.particle_effect.curves['variable.a'].nodes).toEqual({
      ...nodes,
      '0.5000002': { value: 3, slope: 1 }
    })
  })

  it('keeps closely spaced nodes when editing another point of a Bézier chain', () => {
    const nodes = {
      '0.0': { value: 0, slope: 2 },
      '0.50001': { value: 1, slope: -1 },
      '0.50002': { value: 2, slope: 1 },
      '1.0': { value: 0, slope: 0 }
    }
    const source = effect({}, { 'variable.a': { type: 'bezier_chain', input: 'v.age', nodes } })
    const curve = particleTargetCurve(source, particleCurveTargets(source)[0]!)!
    const next = apply(source, 0, moveParticleGraphKey(curve, 0, { value: 3 }))
    expect(next.particle_effect.curves['variable.a'].nodes).toEqual({
      ...nodes,
      '0.0': { value: 3, slope: 2 }
    })
  })
  it('keeps a chain of two keys readable, without the range it ignored', () => {
    const chain = {
      type: 'bezier_chain',
      input: 'v.particle_age / v.particle_lifetime',
      horizontal_range: 5,
      nodes: { '0.0': { value: 0, slope: 1 }, '1.0': { value: 1, slope: 1 } }
    }
    const source = effect({}, { 'variable.a': chain })
    const target = particleCurveTargets(source)[0]!
    const moved = moveParticleGraphKey(particleTargetCurve(source, target)!, 1, { value: 2 })
    const next = apply(source, 0, moved)
    expect(next.particle_effect.curves['variable.a']).toMatchObject({
      type: 'bezier',
      input: chain.input
    })
    expect(next.particle_effect.curves['variable.a'].horizontal_range).toBeUndefined()
    sameShape(particleTargetCurve(next, particleCurveTargets(next)[0]!)!, moved)
  })
  it('changes one node of an authored curve and leaves the rest as written', () => {
    const source = effect(
      { 'minecraft:particle_appearance_billboard': { size: ['v.fade', 'v.fade * 2'] } },
      {
        'variable.fade': {
          type: 'catmull_rom',
          input: 'v.particle_age',
          horizontal_range: 'v.particle_lifetime',
          nodes: ['0', { value: 1 }, 0.5, 0]
        }
      }
    )
    const target = particleCurveTargets(source)[0]!
    expect(particleTargetSharedWith(source, target)).toBe(1)
    const next = apply(
      source,
      0,
      moveParticleGraphKey(particleTargetCurve(source, target)!, 0, { value: 3 })
    )
    expect(next.particle_effect.curves['variable.fade'].nodes).toEqual(['0', { value: 3 }, 0.5, 0])
  })
  it('moves the range into the input for a chain, where the game ignores it', () => {
    const source = effect(
      {},
      {
        'variable.a': {
          ...LINEAR,
          input: 'v.particle_age',
          horizontal_range: 'v.particle_lifetime'
        }
      }
    )
    const target = particleCurveTargets(source)[0]!
    const next = apply(source, 0, addParticleGraphKey(particleTargetCurve(source, target)!, 0.2))
    expect(next.particle_effect.curves['variable.a']).toMatchObject({
      type: 'bezier_chain',
      input: '(v.particle_age) / (v.particle_lifetime)'
    })
    expect(next.particle_effect.curves['variable.a'].horizontal_range).toBeUndefined()
    expect(particleCurveTargets(next)[0]!.overLife).toBe(true)
  })
})

it('keeps every chain point when a drag has less than the usual spacing', () => {
  const curve = read({
    type: 'bezier_chain',
    nodes: { '0.0': 0, '0.00001': 1, '0.001': 2, '1.0': 0 }
  })
  const moved = moveParticleGraphKey(curve, 1, { time: 0.0005, value: 3 })
  expect(moved.keys[1]!.time).toBeGreaterThan(0)
  expect(moved.keys[1]!.time).toBeLessThan(0.001)
  expect(read(writeParticleGraphCurve(moved)).keys.map(key => key.value)).toEqual([0, 3, 2, 0])
})
