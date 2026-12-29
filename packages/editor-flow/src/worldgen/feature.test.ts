import { describe, expect, it } from 'vite-plus/test'
import { EditorDocument, changesTo } from '@salpland/pegea/document'
import { GenerationDocument, generationOrder, GenerationGraph } from '../index'

const open = (type: string, data: object, id = 'test:root') =>
  new GenerationDocument(
    new EditorDocument(
      JSON.stringify({
        format_version: '1.21.10',
        ['minecraft:' + type]: { description: { identifier: id }, ...data }
      })
    )
  )
describe('world generation', () => {
  it('rewires one occurrence without changing any other bytes and rejects stale gestures', () => {
    const source =
      '{"minecraft:weighted_random_feature":{"features":[["a",2], /* keep */ ["a",3.00,{"future":true}]],"custom":"a"}}'
    const doc = new GenerationDocument(new EditorDocument(source))
    const row = doc.card!.rows[1]!
    expect(doc.edit(row, 'b')).toBe(true)
    expect(doc.document.text.toString()).toBe(source.replace('"a",3', '"b",3'))
    expect(doc.edit(row, 'c')).toBe(false)
    expect(doc.card!.rows.map(r => r.target)).toEqual(['a', 'b', undefined])
  })
  it.each([false, true])('preserves scatter shape (nested %s)', nested => {
    const distribution = {
      iterations: 'query.heightmap(0,0)',
      y: { distribution: 'uniform', extent: [1, 8] },
      scatter_chance: { numerator: 1, denominator: 3 }
    }
    const doc = open('scatter_feature', {
      places_feature: ['a', 'b'],
      ...(nested ? { distribution } : distribution)
    })
    const source = doc.document.text.toString()
    expect(doc.card!.rows.find(r => r.label === 'iterations')?.pointer).toContain(
      nested ? '/distribution/iterations' : 'scatter_feature/iterations'
    )
    expect(doc.edit(doc.card!.rows[1]!, 'c')).toBe(true)
    expect(doc.document.text.toString()).toBe(source.replace('"b"', '"c"'))
  })
  it('moves complete conditional entries and ignores extension references', () => {
    const items = [
      { places_feature: 'a', condition: 'v.a', extra: 12 },
      { places_feature: 'b', condition: 'v.b' }
    ]
    const doc = open('conditional_list', {
      conditional_features: items,
      custom: { places_feature: 'unknown' }
    })
    expect(doc.edit(doc.card!.rows[1]!, -1)).toBe(true)
    expect(
      JSON.parse(doc.document.text.toString())['minecraft:conditional_list'].conditional_features
    ).toEqual(items.reverse())
    expect(doc.card!.rows[2]!.target).toBeUndefined()
  })
  it('refuses ambiguous or broken definitions and resumes on repair', () => {
    const doc = open('sequence_feature', { features: ['a'] })
    const previous = doc.card!.rows[0]!
    const valid = doc.document.text.toString()
    for (const text of [
      '{',
      '{"minecraft:a":{},"minecraft:b":{}}',
      '{"minecraft:a":{"key":1,"key":2}}'
    ]) {
      doc.document.apply(changesTo(doc.document.text, text))
      expect(doc.card).toBeNull()
      expect(doc.edit(previous, 'new')).toBe(false)
    }
    doc.document.apply(changesTo(doc.document.text, valid))
    expect(doc.card!.rows[0]!.target).toBe('a')
  })
  it('projects both directions through a rule, shared child and cycle without duplicating cards', () => {
    const rule = open('feature_rules', {
      description: { identifier: 'r', places_feature: 'a' },
      conditions: {
        placement_pass: 'surface_pass',
        'minecraft:biome_filter': [{ all_of: [{ test: 'has_biome_tag', value: 'forest' }] }]
      },
      distribution: { iterations: 5, y: 'query.heightmap(v.worldx,v.worldz)' }
    })
    const a = open('sequence_feature', { features: ['b', 'b'] }, 'a')
    const b = open('search_feature', { places_feature: 'a' }, 'b')
    const graph = new GenerationGraph()
    const files = new Map([
      ['a.json', a.card!],
      ['b.json', b.card!],
      ['r.json', rule.card!]
    ])
    graph.index(files)
    graph.draw(files, 'b.json')
    expect(graph.graph.nodeCount).toBe(3)
    expect(graph.graph.wireCount).toBe(4)
    expect(rule.card!.tags).toEqual(['forest'])
    expect(generationOrder(rule.card!, a.card!)).toBeLessThan(0)
    expect(rule.edit(rule.card!.rows.at(-1)!, 'b')).toBe(true)
    files.set('r.json', rule.card!)
    graph.index(files)
    graph.draw(files, 'a.json')
    expect(graph.callers.get('b')).toEqual(new Set(['a.json', 'r.json']))
    expect(graph.graph.wireCount).toBe(4)
    files.set('other.json', b.card!)
    graph.index(files)
    graph.draw(files, 'a.json')
    expect([...graph.choices.values()]).not.toContain('b')
  })
})
