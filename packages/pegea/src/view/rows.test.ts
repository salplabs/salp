// @vitest-environment jsdom
import { expect, it } from 'vite-plus/test'
import { json, jsonStateAfter } from '../language/json'
import { runEnd, runRole, TOKEN_ROLES, TokenRuns } from '../language/tokens'
import { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import { SpanPainter } from './painter'
import { RowPlan } from './row'
import { Rows } from './rows'

/** What a line has to look like, rendered from scratch. */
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
      role === 'plain' ? part.innerHTML : `<span class="salp-code-${role}">${part.innerHTML}</span>`
    from = runEnd(run)
  }
  return html || '<br>'
}

it('needs no elements of their own for spaces', () => {
  const htmlOf = (line: string) => expectedRow(line, 0)
  expect(htmlOf('  "a": 1  ')).toBe(
    '<span class="salp-code-property">  "a"</span>: <span class="salp-code-number">1  </span>'
  )
  expect(htmlOf('true false')).toBe(
    '<span class="salp-code-keyword">true </span><span class="salp-code-keyword">false</span>'
  )
  expect(htmlOf('   ')).toBe('   ')
})

it.each([
  ['where they are', false],
  ['in order', true]
])('keeps rows %s through random edits, scrolling and selections', (_, isSelectable) => {
  let seed = 7
  const next = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * limit)
  }
  const pieces = ['x', '1', '"', '/*', '*/', '\n', '\n\n\n', '"key": true,\n', '// a\n', '']
  const model = new EditorModel(new EditorDocument('{ "a": [1, 2], "b": "c" },\n'.repeat(60), json))
  const container = document.createElement('div')
  const rows = new Rows(container, new SpanPainter(), {
    language: () => json,
    tabSize: () => 4,
    colorsBrackets: () => false,
    isSelectable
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
    plan.clear()
    for (const line of expected) plan.add(line, 0, 0, -1, null, 0)
    rows.pinned.first = firstPinned
    rows.pinned.last = lastPinned
    rows.update(model.text, plan, changes > 0)
    expect(rows.all.map(row => row.line)).toEqual(expected)
    expect(rows.all.map(row => row.from)).toEqual(expected.map(line => model.text.lineStart(line)))
    const source = model.text.toString()
    const elements = isSelectable ? [...container.children] : rows.all.map(row => row.element)
    expect(elements.map(row => row.innerHTML)).toEqual(
      expected.map(line => expectedRow(source, line))
    )
    for (const line of expected) expect(rows.get(line)?.line).toBe(line)
    expect(rows.get(lines)).toBeUndefined()
  }
})
