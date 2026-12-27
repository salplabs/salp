import { describe, expect, it } from 'vite-plus/test'
import evaluation from '../../../testdata/molang/evaluation.json'
import math from '../../../testdata/molang/math.json'
import { Molang, type MolangEnvironment, type MolangOptions, type MolangValue } from '../src/index'

function basicEnvironment(): MolangEnvironment {
  return {
    variable: { existent: 2 },
    query: { variant: 11 }
  }
}

function evaluationEnvironment(): MolangEnvironment {
  const variants: MolangValue[] = ['1', 2, 3, 4, 5, 6, 6]
  return {
    'context.position.y': 2,
    variable: { existent: 2, temp: 'test', foo: 0 },
    query: {
      variant: 11,
      get_position: () => 0,
      get_equipped_item_name: slot => `diamond_sword_${Number(slot)}`
    },
    rider: {
      slot: 1,
      is: value => value,
      get_length: value => {
        const item = value as unknown
        return Array.isArray(item) ? item.length : typeof item === 'string' ? item.length : 0
      }
    },
    context: {
      position: () => ({ x: 1 }),
      other: { query: { test: 1 } }
    },
    texture: {
      variants,
      skin_id: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      mark_variants: []
    },
    math: {
      add: (a, b) => Number(a) + Number(b)
    },
    test: (a, b) => Number(a) + Number(b)
  }
}

function expectedValue(expected: { type: string; value: number | string }) {
  return expected.value
}

describe.each<{ name: string; options: MolangOptions }>([
  { name: 'interpreter', options: {} },
  { name: 'compiled', options: { useCache: true } },
  { name: 'dynamic compiled', options: { useCache: true, dynamicPaths: true } }
])('shared execution fixtures ($name)', ({ options }) => {
  it.each(evaluation.basic.map(entry => [entry.source, entry.expected] as const))(
    'basic: %s',
    (source, expected) => {
      expect(new Molang(basicEnvironment(), options).execute(source)).toEqual(
        expectedValue(expected)
      )
    }
  )

  it.each(evaluation.environment.map(entry => [entry.source, entry.expected] as const))(
    'environment: %s',
    (source, expected) => {
      expect(new Molang(evaluationEnvironment(), options).execute(source)).toEqual(
        expectedValue(expected)
      )
    }
  )

  it('redirects only to an object subject and never reads the host for it', () => {
    const environment = evaluationEnvironment()
    const molang = new Molang(environment, options)
    expect(molang.execute('context.position.y -> query.variant')).toEqual(0)
    expect(molang.execute('query.missing -> query.variant')).toEqual(0)
    expect(molang.execute('context.other -> query.variant')).toEqual(0)
    expect(molang.execute('context.other -> query.test + 1')).toEqual(2)
    expect(environment.query).not.toHaveProperty('missing')
  })

  it.each(math.cases.map(entry => [entry.source, entry.expected] as const))(
    'math: %s',
    (source, expected) => {
      expect(new Molang({}, options).execute(source)).toBeCloseTo(expected, 10)
    }
  )
})
