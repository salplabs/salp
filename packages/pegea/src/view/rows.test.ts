import { RowPlan } from './rowPlan'
// @vitest-environment jsdom
import { expect, it } from 'vite-plus/test'
import { json, jsonStateAfter } from '../language/json'
import {
  COMMENT,
  NUMBER,
  PLAIN,
  PROPERTY,
  runEnd,
  runRole,
  TOKEN_ROLES,
  TokenRuns,
  TYPE,
  type TokenRole
} from '../language/tokens'
import { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import { readFaces, SpanPainter, TOKEN_CSS } from './painter'
import { Row } from './row'
import { Rows } from './rows'

/** What a line has to look like, rendered from scratch as elements. */
function expectedRow(source: string, line: number): string {
  const lines = source.split('\n')
  const text = lines[line]!
  const before = lines.slice(0, line).map(content => `${content}\n`)
  const runs = new TokenRuns()
  json.tokenize(text, jsonStateAfter(before.join('')), runs)
  runs.finish(text.length)
  runs.joinSpaces(text)
  let from = 0
  let html = ''
  for (const run of runs.data.subarray(0, runs.length)) {
    const part = document.createElement('i')
    part.textContent = text.slice(from, runEnd(run))
    const role = TOKEN_ROLES[runRole(run)]!
    html +=
      role === 'plain' ? part.innerHTML : `<span class="pegea-${role}">${part.innerHTML}</span>`
    from = runEnd(run)
  }
  return html || '<br>'
}

it('makes tokens bold or italic with the variables that themes set', () => {
  const { style } = document.createElement('div')
  style.setProperty('--pegea-comment-style', 'italic')
  style.setProperty('--pegea-type-weight', 'bold')
  const faces = new Uint8Array(TOKEN_ROLES.length)
  expect(readFaces(style, faces)).toBe((1 << COMMENT) | (1 << TYPE))
  expect([faces[COMMENT], faces[TYPE]]).toEqual([2, 1])
  expect(TOKEN_CSS).toContain('font-style:var(--pegea-comment-style,normal)')
  expect(TOKEN_CSS).toContain('font-weight:var(--pegea-type-weight,normal)')
})

it('needs no elements of their own for spaces', () => {
  const htmlOf = (line: string) => expectedRow(line, 0)
  expect(htmlOf('  "a": 1  ')).toBe(
    '<span class="pegea-property">  "a"</span>: <span class="pegea-number">1  </span>'
  )
  expect(htmlOf('true false')).toBe(
    '<span class="pegea-keyword">true </span><span class="pegea-keyword">false</span>'
  )
  expect(htmlOf('   ')).toBe('   ')
})

/** The same with a gradient, which has to start each color where the element would. */
function expectedGradient(source: string, line: number): string {
  const row = new Row(0)
  const template = document.createElement('div')
  template.innerHTML = expectedRow(source, line)
  row.setText(source.split('\n')[line]!)
  const runs = new TokenRuns()
  let end = 0
  for (const node of template.childNodes) {
    if (!node.textContent) continue
    end += node.textContent.length
    const role = node instanceof HTMLElement ? node.className.slice('pegea-'.length) : 'plain'
    runs.push(end, TOKEN_ROLES.indexOf(role as TokenRole))
  }
  new SpanPainter(true).paint(row, runs)
  return row.element.textContent ? row.element.outerHTML : row.element.innerHTML
}

it('colors a row without elements if all characters are equally wide', () => {
  const painter = new SpanPainter(true)
  const row = new Row(0)
  const paint = (text: string, ...tokens: (readonly [number, number])[]) => {
    row.setText(text)
    const runs = new TokenRuns()
    for (const [end, role] of tokens) runs.push(end, role)
    painter.paint(row, runs)
    return [row.element.className, row.element.innerHTML, row.element.style.backgroundImage]
  }
  const image =
    'linear-gradient(90deg,var(--pegea-property) 0 3ch,var(--pegea-punctuation) 0 5ch,var(--pegea-number) 0,var(--pegea-number) 0)'
  const colored = paint('"a": 1', [3, PROPERTY], [5, PLAIN], [6, NUMBER])
  expect(colored.slice(0, 2)).toEqual(['pegea-row pegea-gradient', '"a": 1'])
  expect(colored[2]!.replaceAll(', ', ',')).toBe(image)
  const node = row.element.firstChild
  // The end of the last token does not matter.
  expect(paint('"a": 12', [3, PROPERTY], [5, PLAIN], [7, NUMBER])[2]).toBe(colored[2])
  expect(paint('// a', [4, COMMENT]).slice(0, 2)).toEqual(['pegea-row pegea-gradient', '// a'])
  expect(row.element.firstChild).toBe(node)
  const span = '<span class="pegea-comment">\t// a</span>'
  expect(paint('\t// a', [5, COMMENT])).toEqual(['pegea-row', span, ''])
  expect(paint('{', [1, PLAIN])[0]).toBe('pegea-row pegea-gradient')
  expect(paint('')[1]).toBe('<br>')
})

it.each([
  ['elements', false],
  ['gradients', true]
])('shows the same as a new page through random edits, with %s', (_, usesGradients) => {
  let seed = 7
  const next = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * limit)
  }
  const pieces = ['x', '1', '"', '/*', '*/', '\n', '\n\n\n', '"key": true,\n', '// a\n', '']
  const model = new EditorModel(new EditorDocument('{ "a": [1, 2], "b": "c" },\n'.repeat(60), json))
  const container = document.createElement('div')
  const rows = new Rows(container, new SpanPainter(usesGradients), {
    model,
    tabSize: 4,
    colorsBrackets: false,
    options: {},
    layout: { hiddenBelow: () => 0 }
  })
  model.subscribe(update => rows.apply(update))
  const plan = new RowPlan()
  plan.lastColumn = 80
  let firstLine = 0
  for (let round = 0; round < 1500; round++) {
    const changes = next(3)
    for (let count = 0; count < changes; count++) {
      const from = next(model.text.length + 1)
      const to = Math.min(model.text.length, from + (next(5) ? next(4) : next(120)))
      const insert = model.text.create(pieces[next(pieces.length)]!)
      model.edit({ changes: [{ from, to, insert }] })
    }
    const { lines } = model.text
    if (next(2)) firstLine = next(lines)
    firstLine = Math.min(firstLine, lines - 1)
    const lastLine = Math.min(lines - 1, firstLine + next(12))
    const firstPinned = next(3) ? next(lines) : -1
    const lastPinned =
      firstPinned < 0 || next(2) ? firstPinned : firstPinned + next(lines - firstPinned)

    const shown = new Set<number>()
    for (let line = firstLine; line <= lastLine; line++) shown.add(line)
    for (const line of [firstPinned, lastPinned]) if (line >= 0) shown.add(line)
    const expected = [...shown].sort((a, b) => a - b)
    plan.length = expected.length
    for (const [at, line] of expected.entries()) {
      plan.lines[at] = line
      plan.segments[at] = plan.starts[at] = plan.tops[at] = 0
      plan.ends[at] = -1
      plan.breaks[at] = null
    }
    rows.update(model.text, plan, changes > 0)
    expect(rows.all.map(row => row.line)).toEqual(expected)
    expect(rows.all.map(row => row.from)).toEqual(expected.map(line => model.text.lineStart(line)))
    const source = model.text.toString()
    expect(
      [...container.children].map(row =>
        usesGradients && row.textContent ? row.outerHTML : row.innerHTML
      )
    ).toEqual(expected.map(line => (usesGradients ? expectedGradient : expectedRow)(source, line)))
    for (const line of expected) expect(rows.get(line)?.line).toBe(line)
    expect(rows.get(lines)).toBeUndefined()
  }
})
