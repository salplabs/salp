import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { isProject, selectors } from './project'

test('recognizes commented Salp configs with custom pack IDs', () => {
  assert.ok(
    isProject(`{ // demo
    "name": "demo", "packs": {"custom": "./BP",},
  }`)
  )
  for (const source of [
    '',
    'null',
    '{}',
    '{"name":"app"}',
    '{"name":"app","packs":[]}',
    '{"name":"app","packs":{"key":false}}',
    '{"name":"app","packs":{},"type":"other"}'
  ]) {
    assert.equal(isProject(source), false, source)
  }
})

test('standalone sessions never claim JSON or extension files', () => {
  assert.deepEqual(selectors(undefined, [{ extensions: ['.test'] }]), [
    { scheme: 'file', language: 'molang' },
    { scheme: 'file', language: 'mcfunction' }
  ])
})

test('project selectors use a literal root and only safe, distinct suffixes', () => {
  const baseUri = 'file:///projects/test%20%5B1%5D'
  const filters = selectors(baseUri, [
    { extensions: ['.EX', '.ex', '.*', '.x/y', '.lang', null] },
    null
  ])
  assert.deepEqual(
    filters.slice(0, 4),
    ['molang', 'mcfunction', 'json', 'jsonc'].map(language => ({
      scheme: 'file',
      language,
      pattern: { baseUri, pattern: '**/*' }
    }))
  )
  assert.deepEqual(
    filters.slice(4),
    ['**/*.[mM][aA][tT][eE][rR][iI][aA][lL]', '**/*.[lL][aA][nN][gG]', '**/*.[eE][xX]'].map(
      pattern => ({ scheme: 'file', pattern: { baseUri, pattern } })
    )
  )
})
