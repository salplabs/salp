import { expect, it } from 'vite-plus/test'
import { Molang } from '@salpland/molang'
import {
  compileExpression,
  compiledExpressionCache,
  compiledExpressionCacheLimit,
  isSpawnConstantExpression
} from './particleEvaluation'

it('bounds shared expression storage even when every expression is a literal', () => {
  const molang = new Molang()
  compiledExpressionCache.clear()
  for (let index = 0; index <= compiledExpressionCacheLimit; index++) {
    expect(compileExpression(molang, index).literal).toBe(index)
  }
  expect(compiledExpressionCache.size).toBe(compiledExpressionCacheLimit)
  expect(compiledExpressionCache.has('0')).toBe(false)
  expect(compileExpression(molang, '0').literal).toBe(0)
  compiledExpressionCache.clear()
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
