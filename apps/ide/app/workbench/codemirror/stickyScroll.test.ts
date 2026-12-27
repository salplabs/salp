// @vitest-environment jsdom
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView, lineNumbers } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { languageExtension, type EditorLanguage } from './languageSupport'
import { bracketPairColors } from './bracketColors'
import {
  editorStickyScroll,
  layoutStickyRows,
  renderLine,
  stickyRowLimit,
  stickyScopesAt,
  type StickyGeometry
} from './stickyScroll'

const source = `{
  "minecraft:entity": {
    "components": { "a": {
      "minecraft:health": {
        "value": 10,
        "max": 20
      }
    } },
    "events": {}
  }
}`

function lineOf(text: string) {
  return source.split('\n').findIndex(line => line.includes(text)) + 1
}

function stateFor(doc = source, extensions: Extension = [], language: EditorLanguage = 'jsonc') {
  const state = EditorState.create({ doc, extensions: [languageExtension(language), extensions] })
  // A new state parses for at most 20 ms, too little on a busy machine. Finish the
  // parse, then take the state that holds its tree.
  ensureSyntaxTree(state, doc.length, Infinity)
  return state.update({}).state
}

/** Keeps every scope, however short, to test structure on a small document. */
const all = { minLines: 1 }

describe('stickyScopesAt', () => {
  it('pins the headers of enclosing scopes that start above the line', () => {
    expect(stickyScopesAt(stateFor(), lineOf('"max"'), all).map(scope => scope.line)).toEqual([
      lineOf('"minecraft:entity"'),
      lineOf('"components"'),
      lineOf('"minecraft:health"')
    ])
  })

  it('keeps one header when nested scopes open on the same line', () => {
    const scopes = stickyScopesAt(stateFor(), lineOf('"minecraft:health"') + 1, all)
    expect(scopes.filter(scope => scope.line === lineOf('"components"'))).toHaveLength(1)
  })

  it('does not pin a header that is the line itself', () => {
    expect(stickyScopesAt(stateFor(), lineOf('"minecraft:entity"'))).toEqual([])
  })

  it('records where each scope closes', () => {
    const [entity] = stickyScopesAt(stateFor(), lineOf('"events"'), all)
    expect(entity).toEqual({ line: 2, endLine: source.split('\n').length - 1 })
  })

  it('caps the number of pinned headers', () => {
    expect(stickyScopesAt(stateFor(), lineOf('"max"'), { max: 2, minLines: 1 })).toHaveLength(2)
  })

  it('pins indentation headers in languages without bracket nodes', () => {
    const doc = ['loop(3, {', '\tfor_each(t.e, q.x, {', '\t\tv.a = 1;', '\t});', '});'].join('\n')
    const state = stateFor(doc, EditorState.tabSize.of(4), 'molang')
    expect(stickyScopesAt(state, 3, all)).toEqual([
      { line: 1, endLine: 5 },
      { line: 2, endLine: 4 }
    ])
  })

  it('skips scopes too short to be worth pinning', () => {
    expect(stickyScopesAt(stateFor(), lineOf('"max"')).map(scope => scope.line)).toEqual([
      lineOf('"minecraft:entity"'),
      lineOf('"components"')
    ])
  })

  it('skips headers made only of brackets', () => {
    const doc = [
      '{',
      '  "pools": [',
      '    {',
      '      "rolls": 1,',
      '      "x": 2',
      '    }',
      '  ]',
      '}'
    ].join('\n')
    expect(stickyScopesAt(stateFor(doc), 5, all).map(scope => scope.line)).toEqual([2])
  })

  it('ignores out-of-range lines', () => {
    expect(stickyScopesAt(stateFor(), 0)).toEqual([])
    expect(stickyScopesAt(stateFor(), 999)).toEqual([])
  })
})

/** Fixed-height lines: line `n` spans `[(n - 1) * 10, n * 10)`. */
const LINE = 10
function grid(state: EditorState): StickyGeometry {
  return {
    lineAt: y => Math.max(1, Math.min(state.doc.lines, Math.floor(y / LINE) + 1)),
    lineTop: line => (line - 1) * LINE
  }
}

describe('layoutStickyRows', () => {
  // Scopes: a 1-40, b 2-30, c 3-20; each body is long enough to pin.
  const body = (indent: string, count: number) =>
    Array.from({ length: count }, (_, i) => `${indent}"k${i}": ${i},`)
  const doc = [
    '{',
    '  "a": {',
    '    "b": {',
    '      "c": {',
    ...body('        ', 15),
    '        "end": 0',
    '      },',
    ...body('      ', 9),
    '      "end": 0',
    '    },',
    ...body('    ', 8),
    '    "end": 0',
    '  }',
    '}'
  ].join('\n')
  const state = stateFor(doc)
  const layout = (top: number, max = 3) => {
    const { scopes, push } = layoutStickyRows(state, grid(state), top, LINE, max)
    return { lines: scopes.map(scope => scope.line), push }
  }

  it('shows nothing at the top of the document', () => {
    expect(layout(0)).toEqual({ lines: [], push: 0 })
  })

  it('pins one row per slot, outermost first', () => {
    expect(layout(LINE * 3)).toEqual({ lines: [2, 3, 4], push: 0 })
    expect(layout(LINE * 3, 2)).toEqual({ lines: [2, 3], push: 0 })
  })

  it('pins a header once it has fully scrolled out of view', () => {
    // Line 2 still shows a pixel; once it is gone the deeper headers, already
    // drawn in the slots below, are pinned where they stand.
    expect(layout(LINE * 2 - 1)).toEqual({ lines: [], push: 0 })
    expect(layout(LINE * 2)).toEqual({ lines: [2, 3, 4], push: 0 })
  })

  it('slides the last row up as its closing line arrives', () => {
    const closing = doc.split('\n').findIndex(line => line === '      },') + 1
    // The innermost scope's closer reaches 4px into the third slot.
    const top = (closing - 1) * LINE - 2 * LINE - 6
    expect(layout(top)).toEqual({ lines: [2, 3, 4], push: 4 })
    expect(layout(top + 6).lines).toEqual([2, 3])
  })

  it('never shrinks then regrows while scrolling one pixel at a time', () => {
    let previous = 0
    let drops = 0
    for (let top = 1; top < LINE * 40; top++) {
      const count = layout(top).lines.length
      if (count < previous) drops++
      previous = count
    }
    // Three scopes close one after another; nothing else removes a row.
    expect(drops).toBeLessThanOrEqual(3)
  })
})

describe('stickyRowLimit', () => {
  it('keeps the setting in tall editors and shrinks in short ones', () => {
    expect(stickyRowLimit(3, 800, 20)).toBe(3)
    expect(stickyRowLimit(3, 160, 20)).toBe(2)
    expect(stickyRowLimit(3, 60, 20)).toBe(0)
  })
})

describe('sticky header rows', () => {
  const header = '    "components": { "a": {'

  it('colors brackets by depth like the editor', () => {
    const state = stateFor(source, bracketPairColors())
    const row = renderLine(state, lineOf('"components"'), true)
    expect(row.textContent).toBe(header)
    const brackets = [...row.querySelectorAll('[class^="cm-salp-bracket-"]')]
    expect(brackets.map(bracket => [bracket.className, bracket.textContent])).toEqual([
      ['cm-salp-bracket-2', '{'],
      ['cm-salp-bracket-0', '{']
    ])
  })

  it('leaves brackets plain without bracket colors', () => {
    const row = renderLine(stateFor(), lineOf('"components"'))
    expect(row.textContent).toBe(header)
    expect(row.querySelector('[class^="cm-salp-bracket-"]')).toBeNull()
  })
})

describe('editor file chrome', () => {
  let view: EditorView | undefined
  afterEach(() => view?.destroy())

  it('skips gutter measurements and repeated hidden writes without pinned rows', () => {
    view = new EditorView({
      parent: document.body,
      doc: source,
      extensions: [languageExtension('jsonc'), lineNumbers(), editorStickyScroll()]
    })
    const sticky = view.dom.querySelector<HTMLElement>('.cm-salp-sticky')!
    const gutters = view.dom.querySelector<HTMLElement>('.cm-gutters')!
    const bounds = vi.spyOn(gutters, 'getBoundingClientRect')
    const measure = vi.spyOn(view, 'requestMeasure')
    const mutations = new MutationObserver(() => {})
    mutations.observe(sticky, { attributes: true })
    view.scrollDOM.dispatchEvent(new Event('scroll'))
    const request = measure.mock.calls.find(([value]) => value?.key)?.[0]
    expect(request).toBeDefined()
    request!.write!(request!.read(view), view)
    expect(bounds).not.toHaveBeenCalled()
    expect(mutations.takeRecords()).toHaveLength(0)
    mutations.disconnect()
  })

  it('mounts sticky scroll hidden at the top of the document', () => {
    view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: source,
        extensions: [languageExtension('jsonc'), editorStickyScroll()]
      })
    })
    const sticky = view.dom.querySelector<HTMLElement>('.cm-salp-sticky')
    expect(sticky?.hidden).toBe(true)
    // Rows sit outside the scroller; wheel input over them scrolls the editor.
    const scrollBy = vi.fn()
    view.scrollDOM.scrollBy = scrollBy as typeof view.scrollDOM.scrollBy
    const wheel = new WheelEvent('wheel', { deltaY: 3, deltaMode: 1, cancelable: true })
    sticky!.dispatchEvent(wheel)
    expect(scrollBy).toHaveBeenCalledWith(0, 3 * view.defaultLineHeight)
    expect(wheel.defaultPrevented).toBe(true)
    view.destroy()
    expect(sticky?.isConnected).toBe(false)
    view = undefined
  })
})
