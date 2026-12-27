import { describe, expect, it } from 'vitest'
import {
  biomeSummary,
  biomeTag,
  biomeTest,
  changeTest,
  parseBiomeFilter,
  writeBiomeFilter
} from './biomeFilters'
import { aliasNames, parseAliases, writeAliases } from './poolAliases'

const tag = (value: string) => ({ test: 'has_biome_tag', value })

describe('biome filters', () => {
  it('reads one condition as the first of several alternatives', () => {
    const root = parseBiomeFilter([tag('forest')])
    expect(root).toMatchObject({ match: 'any_of', children: [{ kind: 'test' }] })
    expect(writeBiomeFilter(root)).toEqual([tag('forest')])
    expect(writeBiomeFilter({ ...root, children: [...root.children, biomeTag('taiga')] })).toEqual([
      { any_of: [tag('forest'), tag('taiga')] }
    ])
  })
  it('requires a second condition beside a single exclusion', () => {
    const not = { ...tag('desert'), operator: '!=' }
    for (const filter of [[not], [{ any_of: [not] }]]) {
      const root = parseBiomeFilter(filter)
      expect(root.match).toBe('all_of')
      expect(writeBiomeFilter(root)).toEqual([not])
    }
  })
  it('keeps nested groups, operators and unknown fields', () => {
    const filter = [
      tag('overworld'),
      { any_of: [tag('forest'), { all_of: [tag('taiga'), { ...tag('mega'), operator: '!=' }] }] },
      { none_of: [{ test: 'is_family', subject: 'other', value: 'x' }] }
    ]
    const root = parseBiomeFilter(filter)
    expect(root.match).toBe('all_of')
    expect(writeBiomeFilter(root)).toEqual(filter)
    expect(biomeSummary(root)).toBe(
      'overworld and (forest or (taiga and not mega)) and (not family)'
    )
  })
  it('requires everything one object holds side by side', () => {
    expect(writeBiomeFilter(parseBiomeFilter({ ...tag('ocean'), none_of: [tag('deep')] }))).toEqual(
      [tag('ocean'), { none_of: [tag('deep')] }]
    )
  })
  it('allows every biome without conditions', () => {
    expect(writeBiomeFilter(parseBiomeFilter(undefined))).toBeUndefined()
    expect(biomeSummary(parseBiomeFilter([]))).toBe('Every biome')
  })
  it('leaves out the default operator', () => {
    expect(changeTest(biomeTest('is_biome', 'x', '!='), { operator: '==' }).raw).toEqual({
      test: 'is_biome',
      value: 'x'
    })
  })
})

describe('pool aliases', () => {
  const source = [
    { alias: 'demo:walls', target: 'demo:stone' },
    {
      alias: 'demo:mobs',
      targets: [
        { weight: 3, data: 'demo:zombie' },
        { weight: 1, data: 'demo:spider' }
      ]
    },
    {
      groups: [
        { weight: 1, data: [{ alias: 'demo:roof', target: 'demo:flat' }] },
        { weight: 2, data: [{ alias: 'demo:roof', target: 'demo:pointed' }] }
      ]
    },
    { unknown: true }
  ]
  it('reads and writes every kind of entry', () => {
    const entries = parseAliases(source)
    expect(entries.map(entry => entry.kind)).toEqual(['alias', 'alias', 'group', 'unknown'])
    expect(writeAliases(entries)).toEqual(source)
    expect(aliasNames(entries)).toEqual(['demo:walls', 'demo:mobs', 'demo:roof'])
    expect(writeAliases([])).toBeUndefined()
  })
})
