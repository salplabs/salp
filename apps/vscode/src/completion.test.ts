import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { allowTrigger, matchQuotedEdits, startsJsonValue } from './completion'

test('JSON layout edits leave Enter available without losing value completions', () => {
  for (const language of ['json', 'jsonc']) {
    for (const char of [',', '{', '[', ' ', '\n', '\t']) {
      assert.equal(allowTrigger(language, char), false, char)
    }
    for (const char of ['"', ':', '.', '/', '@', '-']) {
      assert.equal(allowTrigger(language, char), true, char)
    }
  }
})

test('command triggers stay local to the languages that use them', () => {
  for (const char of [' ', ',', '{', '[']) {
    assert.ok(allowTrigger('mcfunction', char))
    assert.ok(allowTrigger('custom', char))
    assert.ok(!allowTrigger('molang', char))
    assert.ok(!allowTrigger('salp-lang', char))
  }
  assert.ok(allowTrigger('molang', '.'))
  assert.ok(allowTrigger('salp-lang', '='))
})

test('suggestions for a quoted property match the text they replace', () => {
  const document = { lineAt: () => ({ text: '  "mi' }) } as never
  const at = (character: number) => ({ start: { line: 0, character } })
  const items = [
    { label: 'minecraft:health', range: at(2) },
    { label: 'minecraft:health', filterText: 'health', range: { inserting: at(2) } },
    { label: { label: '"quoted"' }, range: at(2) },
    { label: 'plain', range: at(3) },
    { label: 'no range' }
  ]
  matchQuotedEdits(document, items as never)
  assert.deepEqual(
    items.map(item => item.filterText),
    ['"minecraft:health', '"health', undefined, undefined, undefined]
  )
})

test('only the space after a property colon asks for values', () => {
  for (const before of ['"a": ', '  "a" : ', '{"a\\"b": 1, "c": ']) {
    assert.ok(startsJsonValue('json', before), before)
    assert.ok(!startsJsonValue('molang', before), before)
  }
  for (const before of ['"a", ', '"a":  ', '"say: ', '"a": "b: ', '{ ', ' '])
    assert.ok(!startsJsonValue('json', before), before)
})
