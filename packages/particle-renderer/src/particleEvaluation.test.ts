import { expect, it } from 'vite-plus/test'
import { Molang } from '@salplabs/molang'
import { compileExpression, isSpawnConstantExpression } from './particleEvaluation'

it('bounds shared expression storage even when every expression is a literal', () => {
  const molang = new Molang()
  const first = compileExpression(molang, 0)
  const second = compileExpression(molang, 1)
  for (let index = 2; index < 8192; index++) {
    expect(compileExpression(molang, index).staticValue).toBe(index)
  }
  expect(compileExpression(molang, '0')).toBe(first)
  expect(compileExpression(molang, 8192).staticValue).toBe(8192)
  expect(compileExpression(molang, '1')).toBe(second)
  const again = compileExpression(molang, '0')
  expect(again).not.toBe(first)
  expect(again.staticValue).toBe(0)
})

it('conservatively identifies spawn-constant particle expressions', () => {
  expect(isSpawnConstantExpression(16)).toBe(true)
  expect(isSpawnConstantExpression('math.round(variable.particle_random_1 * 3) * 16')).toBe(true)
  expect(isSpawnConstantExpression('v.particle_lifetime * 2')).toBe(true)
  expect(isSpawnConstantExpression('variable.particle_age * 16')).toBe(false)
  expect(isSpawnConstantExpression('variable.emitter_age * 16')).toBe(false)
  expect(isSpawnConstantExpression('variable.custom_uv')).toBe(false)
  expect(isSpawnConstantExpression('math.random(0, 3) * 16')).toBe(false)
  expect(isSpawnConstantExpression('query.anim_time')).toBe(false)
})
