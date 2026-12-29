// @vitest-environment jsdom
import { expect, it } from 'vite-plus/test'
import { TOKEN_ROLES } from '../language/tokens'
import { json } from '../language/json'
import { MarkBuffer } from '../marks/markSet'
import { createEditor, rowTokens, stubPage } from '../testPage'
import { Text } from '../text/text'
import { readDirectives, showDirectives } from './directives'

function tokens(source: string): [string, string][] {
  const found = new MarkBuffer()
  readDirectives(Text.of(source), found)
  return Array.from({ length: found.length }, (_, index) => [
    source.slice(found.from[index], found.to[index]),
    TOKEN_ROLES[found.value[index]!]!
  ])
}
const names = (source: string) =>
  tokens(source)
    .filter(([, role]) => role === 'function')
    .map(([text]) => text)

it('colors directives, options, values and paths', () => {
  const source =
    '/* docs @import<omit=true, array=concat, count=1.5>("./日本.json") @omit tail */\n{"x": 1}'
  expect(tokens(source).filter(([, role]) => role !== 'operator')).toEqual([
    ['@import', 'function'],
    ['omit', 'property'],
    ['true', 'keyword'],
    ['array', 'property'],
    ['concat', 'string'],
    ['count', 'property'],
    ['1.5', 'number'],
    ['"./日本.json"', 'string'],
    ['@omit', 'function']
  ])
})

it('leaves later comments and text that only looks like a directive alone', () => {
  for (const source of [
    '// docs\n/* @omit */\n{}',
    '/* docs */ /* @omit */ {}',
    '{ /* @omit */ "text": "@import<array=concat>(x)" }',
    '{}\n/* @omit */',
    '',
    '  '
  ])
    expect(tokens(source)).toEqual([])
})

it('handles directives that are not complete, and quotes across lines', () => {
  expect(names('/* @im')).toEqual(['@im'])
  const source =
    '/* @import<array="@fake, < > \\"ok\\"">(\'first\n@also_fake\')\n @extend(./base.json) */\n{}'
  expect(names(source)).toEqual(['@import', '@extend'])
  expect(tokens(source)).toContainEqual(["'first\n@also_fake'", 'string'])
})

it('finds an argument on another line than the options, but not than the name', () => {
  const source = '/* @import<array=concat>\n("./@omit.json")\n@omit\n("text") */\n{}'
  expect(names(source)).toEqual(['@import', '@omit'])
  expect(tokens(source)).toContainEqual(['"./@omit.json"', 'string'])
  expect(tokens(source)).not.toContainEqual(['"text"', 'string'])
})

it('follows edits', () => {
  stubPage(800, 400)
  const { view } = createEditor('/* @im */\n{}', {}, json)
  showDirectives(view)
  view.flush()
  const shown = () =>
    view.rows.all
      .flatMap(rowTokens)
      .filter(([role]) => role === 'function')
      .map(([, text]) => text.trim())
  const edit = (from: number, to: number, insert: string) => {
    view.model.edit({ changes: [{ from, to, insert: Text.of(insert) }] })
    view.flush()
  }
  expect(shown()).toEqual(['@im'])
  edit(6, 6, 'port<array=concat>(./base.json)')
  expect(shown()).toEqual(['@import'])
  edit(0, 0, '// docs\n')
  expect(shown()).toEqual([])
  edit(0, 8, '')
  expect(shown()).toEqual(['@import'])
})
