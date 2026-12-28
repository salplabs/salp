// @vitest-environment jsdom
import { expect, it } from 'vite-plus/test'
import { json, jsonStateAfter } from '../language/json'
import { runEnd, runRole, TOKEN_ROLES, TokenRuns } from '../language/tokens'
import { EditorDocument } from '../model/document'
import { EditorModel } from '../model/editorModel'
import { createPainter } from './painter'
import { Rows } from './rows'

/** What a line has to look like, rendered from scratch. */
function expectedRow(source: string, line: number): string {
  const lines = source.split('\n')
  const text = lines[line]!
  const before = lines.slice(0, line).map(content => `${content}\n`)
  const runs = new TokenRuns()
  json.tokenize(text, jsonStateAfter(before.join('')), runs)
  runs.finish(text.length)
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

it('shows the same as a new page through random edits, scrolling and selections', () => {
  let seed = 7
  const next = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * limit)
  }
  const pieces = ['x', '1', '"', '/*', '*/', '\n', '\n\n\n', '"key": true,\n', '// a\n', '']
  const model = new EditorModel(new EditorDocument('{ "a": [1, 2], "b": "c" },\n'.repeat(60), json))
  const container = document.createElement('div')
  const rows = new Rows(container, createPainter('spans'), json, 4)
  model.subscribe(update => rows.apply(update))
  const window = {
    firstLine: 0,
    lastLine: 0,
    firstPinned: -1,
    lastPinned: -1,
    firstColumn: 0,
    lastColumn: 80
  }
  for (let round = 0; round < 1500; round++) {
    const changes = next(3)
    for (let count = 0; count < changes; count++) {
      const from = next(model.text.length + 1)
      const to = Math.min(model.text.length, from + (next(5) ? next(4) : next(120)))
      const insert = model.text.create(pieces[next(pieces.length)]!)
      model.edit({ changes: [{ from, to, insert }] })
    }
    const { lines } = model.text
    if (next(2)) window.firstLine = next(lines)
    window.firstLine = Math.min(window.firstLine, lines - 1)
    window.lastLine = Math.min(lines - 1, window.firstLine + next(12))
    window.firstPinned = next(3) ? next(lines) : -1
    window.lastPinned =
      window.firstPinned < 0 || next(2)
        ? window.firstPinned
        : window.firstPinned + next(lines - window.firstPinned)
    rows.update(model.text, window, changes > 0)

    const shown = new Set<number>()
    for (let line = window.firstLine; line <= window.lastLine; line++) shown.add(line)
    for (const line of [window.firstPinned, window.lastPinned]) if (line >= 0) shown.add(line)
    const expected = [...shown].sort((a, b) => a - b)
    expect(rows.all.map(row => row.line)).toEqual(expected)
    const source = model.text.toString()
    expect([...container.children].map(row => row.innerHTML)).toEqual(
      expected.map(line => expectedRow(source, line))
    )
    for (const line of expected) expect(rows.get(line)?.line).toBe(line)
    expect(rows.get(lines)).toBeUndefined()
  }
})
