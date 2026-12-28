import { Text } from '@salpland/code-editor'
import { expect, it } from 'vitest'
import { variablesAt } from './expressionVariableModel'

const variables = [{ name: 'speed', detail: 'Curve' }]
it.each([
  ['variable.', true],
  ['math.sin(v.sp', true],
  ['query.v.', true],
  ['query.', false],
  ['myv.', false],
  ['variable', false]
])('behind %j: %s', (source, isOffered) => {
  const found = variablesAt(Text.of(source), source.length, variables)
  expect(found?.items.map(({ label }) => label) ?? []).toEqual(isOffered ? ['speed'] : [])
})
