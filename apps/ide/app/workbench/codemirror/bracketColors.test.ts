// @vitest-environment jsdom
import { parsedState } from '../../../test/codeMirror'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it } from 'vitest'
import { languageExtension } from './languageSupport'
import { EDITOR_BRACKET_COLOR_COUNT } from '@salpland/ide-runtime/browser/shell'
import { BRACKET_COLOR_COUNT, bracketDepths, bracketPairColors } from './bracketColors'
import { treeMarksBrackets } from './codeStructure'
import { bracketScanState, visitBrackets } from './bracketScan'

function depths(doc: string, from = 0, to = doc.length, language = 'jsonc') {
  const initial = EditorState.create({ doc, extensions: [languageExtension(language)] })
  const state = parsedState(initial, doc.length, 5000)
  const out: string[] = []
  bracketDepths(state, from, to, (start, end, depth, matched) =>
    out.push(`${doc.slice(start, end)}${matched ? depth : '!'}`)
  )
  return out
}

it('cycles through as many colors as a theme sets', () => {
  expect(BRACKET_COLOR_COUNT).toBe(EDITOR_BRACKET_COLOR_COUNT)
})

describe('bracketDepths', () => {
  it('assigns matching pairs the same depth', () => {
    expect(depths('{ "a": [ { "b": [] } ] }')).toEqual([
      '{0',
      '[1',
      '{2',
      '[3',
      ']3',
      '}2',
      ']1',
      '}0'
    ])
  })

  it('ignores brackets inside strings and comments', () => {
    expect(depths('{ "a": "[{", /* } ] */ "b": 1 }')).toEqual(['{0', '}0'])
  })

  it('seeds the depth for a range that starts inside nested brackets', () => {
    const doc = '{ "a": [ { "b": [] } ] }'
    expect(depths(doc, doc.indexOf('"b"'))).toEqual(['[3', ']3', '}2', ']1', '}0'])
  })

  it('flags unmatched brackets without shifting later depths', () => {
    expect(depths('{ "a": [1] } } [2]')).toEqual(['{0', '[1', ']1', '}0', '}!', '[0', ']0'])
    expect(depths('[1, [2]')).toContain('[!')
  })

  it('pairs brackets that follow an operand in code', () => {
    const doc = 'const x: string[] = arr[0]; foo({ a: [1] })'
    expect(depths(doc, 0, doc.length, 'javascript')).toEqual([
      '[0',
      ']0',
      '[0',
      ']0',
      '(0',
      '{1',
      '[2',
      ']2',
      '}1',
      ')0'
    ])
  })

  it('seeds the depth inside brackets that follow an operand', () => {
    const doc = 'arr[foo(1, [2])]'
    expect(depths(doc, doc.indexOf('1'), doc.length, 'javascript')).toEqual([
      '[2',
      ']2',
      ')1',
      ']0'
    ])
  })

  it('works for code grammars', () => {
    expect(depths('function f(a) { return [a] }', 0, undefined, 'javascript')).toEqual([
      '(0',
      ')0',
      '{0',
      '[1',
      ']1',
      '}0'
    ])
  })
})

describe('bracketPairColors', () => {
  let view: EditorView | undefined
  afterEach(() => view?.destroy())

  it('decorates brackets with cycling depth classes', () => {
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: '[[[[1]]]]',
        extensions: [languageExtension('jsonc'), bracketPairColors()]
      })
    })
    const classes = [...view.contentDOM.querySelectorAll('[class*="cm-salp-bracket-"]')].map(
      node => node.className.match(/cm-salp-bracket-(\d)/)![1]
    )
    expect(classes).toEqual(['0', '1', '2', '0', '0', '2', '1', '0'])
  })
})

describe('scanner fallback', () => {
  function scanned(state: EditorState, from = 0, to = state.doc.length) {
    const out: string[] = []
    visitBrackets(state, from, to, (position, depth, opening, partner) =>
      out.push(
        `${state.sliceDoc(position, position + 1)}${opening || partner !== null ? depth : '!'}`
      )
    )
    return out
  }
  const scanState = (doc: string, language?: string) =>
    EditorState.create({
      doc,
      extensions: [language ? languageExtension(language) : [], bracketScanState]
    })

  it('is used for grammars without bracket nodes', () => {
    expect(treeMarksBrackets(scanState('{}', 'jsonc'))).toBe(true)
    expect(treeMarksBrackets(scanState('{}', 'javascript'))).toBe(true)
    expect(treeMarksBrackets(scanState('()', 'molang'))).toBe(false)
    expect(treeMarksBrackets(scanState('()', 'mcfunction'))).toBe(false)
    expect(treeMarksBrackets(scanState('()'))).toBe(false)
  })

  it('reports depths and stray closers, skipping strings and comments', () => {
    expect(scanned(scanState('math.sin((v.x + 1) * q.life) ) "(" // ['))).toEqual([
      '(0',
      '(1',
      ')1',
      ')0',
      ')!'
    ])
  })

  it('seeds the depth for a range deep in the document', () => {
    const doc = `${'{\n'.repeat(200)}[x]\n${'}\n'.repeat(200)}`
    const state = scanState(doc)
    expect(scanned(state, doc.indexOf('['), doc.indexOf(']') + 3)).toEqual(['[200', ']200', '}199'])
  })

  it('matches a fresh scan after incremental edits', () => {
    const line = (index: number) => `v.a${index} = (q.x * [${index}, (1 + ${index})]);`
    let state = scanState(Array.from({ length: 500 }, (_, index) => line(index)).join('\n'))
    scanned(state)
    const edits = [
      { from: 10, insert: '((' },
      { from: 4000, insert: ')' },
      { from: 20, to: 40, insert: '' },
      { from: 9000, insert: '\n[\n' }
    ]
    for (const change of edits) {
      state = state.update({ changes: change }).state
      const from = state.doc.lineAt(Math.min(change.from + 50, state.doc.length)).from
      expect(scanned(state, from, Math.min(from + 2000, state.doc.length))).toEqual(
        scanned(scanState(state.doc.toString()), from, Math.min(from + 2000, state.doc.length))
      )
    }
  })

  it('colors Molang and plain text through the editor', () => {
    for (const language of ['molang', undefined]) {
      const view = new EditorView({
        parent: document.body,
        state: EditorState.create({
          doc: 'math.max((1), 2) )',
          extensions: [language ? languageExtension(language) : [], bracketPairColors()]
        })
      })
      const classes = [...view.contentDOM.querySelectorAll('[class*="cm-salp-bracket-"]')].map(
        node => node.className.match(/cm-salp-bracket-(\w+)/)![1]
      )
      expect(classes).toEqual(['0', '1', '1', '0'])
      view.destroy()
    }
  })
})
