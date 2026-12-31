import { planTransformerEdit, type TransformerEdit } from '@salplabs/editor-json-form'
import { describe, expect, it } from 'vitest'
import cases from '../../../../../crates/project/tests/build_settings.json'
import { readComment } from '../../../test/transformerComment'
import {
  addCombinedFile,
  changeCombinedFile,
  changeDebugEvents,
  combinedFiles,
  debugEvents,
  fileChoices,
  inWords,
  pathFrom,
  removeCombinedFile,
  resolvePath,
  statementIssues,
  type CombinedFileChange
} from './buildSettings'

const statementsOf = (body: string) => readComment(`/* ${body} */`)!.statements
const names = (body: string) => combinedFiles(statementsOf(body)).map(({ path }) => path)

/** What the comment says after an edit. */
function after(body: string, edit: TransformerEdit): string {
  const source = `/* ${body} */\n{}`
  const change = planTransformerEdit(source, readComment(source), edit)!
  const next = source.slice(0, change.from) + change.insert + source.slice(change.to)
  return next.slice(0, next.indexOf('{}')).replace(/^\/\* | \*\/\n$/g, '')
}
const changed = (body: string, path: string, change: CombinedFileChange) => {
  const statements = statementsOf(body)
  const file = combinedFiles(statements).find(file => file.path === path)!
  return after(body, changeCombinedFile(statements, file, change))
}

describe('files to combine', () => {
  it('are in the order in which a build merges them', () => {
    expect(names('@import(a, b) @omit @extend(c, d) @extend(e)')).toEqual(['a', 'b', 'd', 'c', 'e'])
  })

  it.each([
    ['@extend(a)', 'a', { winner: 'other' }, '@import(a)'],
    ['@import<array=replace>(a)', 'a', { winner: 'this' }, '@extend<array=replace>(a)'],
    ['@extend(a)', 'a', { replacesLists: true }, '@extend<array=replace>(a)'],
    ['@extend<array=replace>(a)', 'a', { replacesLists: false }, '@extend(a)'],
    ['@import(a)', 'a', { isLeftOut: true }, '@import<omit=true>(a)'],
    ['@import(a, b)', 'a', { path: 'c' }, '@import(c, b)'],
    ['@import(a, b, c)', 'b', { winner: 'this' }, '@import(a) @extend(b) @import(c)'],
    // The last file of an extend is merged first, so its parts change places.
    ['@extend(a, b, c)', 'b', { winner: 'other' }, '@extend(c) @import(b) @extend(a)'],
    [
      '@import<array=replace>(a, b)',
      'b',
      { isLeftOut: true },
      '@import<array=replace>(a) @import<array=replace, omit=true>(b)'
    ]
  ] as const)('%s: changes %s to %o', (body, path, change, expected) => {
    expect(changed(body, path, change)).toBe(expected)
  })

  // A test of the build checks what these comments make of the files.
  it.each(cases)('$name', ({ comment, file, change, expected }) => {
    expect(changed(comment, file, change as CombinedFileChange)).toBe(expected)
  })

  it.each([
    ['@import<array=true>(a)', true],
    ['@import<replace_arrays=true>(a)', true],
    ['@import<replace_arrays=replace>(a)', true],
    // The build takes the newer name if both are there.
    ['@import<array=concat, replace_arrays=true>(a)', false],
    ['@import<array=false>(a)', false]
  ])('%s: knows whether it replaces lists', (body, expected) => {
    expect(combinedFiles(statementsOf(body))[0]!.replacesLists).toBe(expected)
  })

  it('may stay out of the build whoever wins', () => {
    const isLeftOut = (body: string) => combinedFiles(statementsOf(body))[0]!.isLeftOut
    expect(isLeftOut('@import<omit=true>(a)')).toBe(true)
    expect(isLeftOut('@extend<omit=true>(a)')).toBe(true)
    expect(isLeftOut('@extend<omit=false>(a)')).toBe(false)
  })

  it('keep their order when one of them changes', () => {
    const body = '@extend(a, b, c)'
    expect(names(changed(body, 'b', { winner: 'other' }))).toEqual(names(body))
  })

  it('go one by one', () => {
    const remove = (body: string, at: number) => {
      const statements = statementsOf(body)
      return after(body, removeCombinedFile(statements, combinedFiles(statements)[at]!))
    }
    expect(remove('@import(a, b) @omit', 0)).toBe('@import(b) @omit')
    expect(remove('@import(a) @omit', 0)).toBe('@omit')
  })

  it('start as templates of this file', () => {
    expect(after('@omit', addCombinedFile('./a.json'))).toBe('@omit @extend(./a.json)')
  })
})

it('changes the events with debug messages, also the one in an option', () => {
  const body = '@debug<id=a>(b)'
  const statements = statementsOf(body)
  expect(debugEvents(statements[0]!)).toEqual(['b', 'a'])
  expect(after(body, changeDebugEvents(statements, 0, ['b', 'a', 'c']))).toBe('@debug<id=a>(b, c)')
  expect(after(body, changeDebugEvents(statements, 0, ['b']))).toBe('@debug(b)')
  expect(after(body, changeDebugEvents(statements, 0, []))).toBe('@debug')
})

it('puts a problem at the file that it is about', () => {
  const body = '@import(a, gone)'
  const [statement] = statementsOf(body)
  const issue = {
    message: '',
    severity: 'error' as const,
    fixes: [],
    transformer: null,
    rule: 'std/transformer/missing-file',
    about: 'gone'
  }
  const whole = { ...issue, rule: 'std/transformer/option', transformer: 'import', about: body }
  const at = (argument: number) => statementIssues([issue, whole], statement!, body, argument)
  expect(at(0)).toEqual([whole])
  expect(at(1)).toEqual([issue])
  expect(statementIssues([issue], statementsOf('@omit')[0]!, '@omit')).toEqual([])
  expect(inWords(issue).message).toBe("This file doesn't exist.")
})

it.each([
  ['BP/entities/a.json', 'BP/entities/b.json', './b.json'],
  ['BP/entities/a.json', 'BP/entities/base/b.json', './base/b.json'],
  ['BP/entities/big/a.json', 'BP/items/b.json', '../../items/b.json'],
  ['BP/entities/a.json', 'RP/entity/b.json', 'RP/entity/b.json']
])('%s names %s as %s', (from, target, path) => {
  expect(pathFrom(from, target)).toBe(path)
  expect(resolvePath(from, path)).toBe(target)
})

it('opens nothing outside of the project', () => {
  expect(resolvePath('BP/a.json', '../../b.json')).toBeNull()
  expect(resolvePath('BP/a.json', '/etc/b.json')).toBeNull()
  expect(resolvePath('BP/a.json', '')).toBeNull()
})

it('offers files of the same kind in the same pack first, and never the file itself', () => {
  const files = [
    'packs/RP/entity/bee.json',
    'packs/BP/scripts/main.ts',
    'packs/BP/items/honey.json',
    'packs/BP/entities/bee.json',
    'packs/BP/entities/base/insect.jsonc',
    'packs/BP/manifest.json'
  ]
  const { search, folder, near } = fileChoices('packs/BP/entities/bee.json', files)
  expect(folder).toBe('packs/BP/entities')
  expect(near).toBe(1)
  expect(search.paths).toEqual([
    'packs/BP/entities/base/insect.jsonc',
    'packs/BP/items/honey.json',
    'packs/BP/manifest.json',
    'packs/RP/entity/bee.json'
  ])
})
