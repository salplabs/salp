import { describe, expect, it } from 'vite-plus/test'
import { javascript } from '../language/javascript'
import { json } from '../language/json'
import { invertChanges, type Change } from '../model/changes'
import { noLexer, type Lexer } from './lexer'
import { CHUNK_SIZE, Text } from './text'
import { isLeaf, MERGE_SIZE, type Leaf, type Tree } from './tree'

/** Deterministic, so a failure can be repeated. */
function random(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * limit)
  }
}

function leavesOf(text: Text): Leaf[] {
  const leaves: Leaf[] = []
  const walk = (tree: Tree): void => {
    if (isLeaf(tree)) leaves.push(tree)
    else {
      walk(tree.left)
      walk(tree.right)
    }
  }
  if (text['root']) walk(text['root'])
  return leaves
}

/** Checks everything that nodes know about their text, and that the tree is balanced. */
function checkTree(tree: Tree, lexer: Lexer): string {
  if (isLeaf(tree)) {
    const { chunk, from, length } = tree
    const breaks: number[] = []
    for (let at = chunk.text.indexOf('\n'); at >= 0; at = chunk.text.indexOf('\n', at + 1))
      breaks.push(at)
    if (chunk.breaks.length !== breaks.length || breaks.some((at, i) => chunk.breaks[i] !== at))
      throw new Error('Wrong newlines')
    const text = chunk.text.slice(from, from + length)
    expect(length).toBeGreaterThan(0)
    expect(chunk.text.length).toBeLessThanOrEqual(CHUNK_SIZE)
    expect(text.length).toBe(length)
    expect(tree.breaks).toBe(text.split('\n').length - 1)
    if (lexer.scan) expect(tree.flow).toBe(lexer.scan(text))
    return text
  }
  const { left, right } = tree
  const text = checkTree(left, lexer) + checkTree(right, lexer)
  expect(Math.abs(left.height - right.height)).toBeLessThanOrEqual(1)
  expect(tree.height).toBe(Math.max(left.height, right.height) + 1)
  expect(tree.length).toBe(text.length)
  expect(tree.breaks).toBe(left.breaks + right.breaks)
  if (lexer.scan) expect(tree.flow).toBe(lexer.scan(text))
  return text
}

const splice = (source: string, changes: readonly Change[]) => {
  let result = ''
  let done = 0
  for (const { from, to, insert } of changes) {
    result += source.slice(done, from) + insert.toString()
    done = to
  }
  return result + source.slice(done)
}

const PIECES = ['', 'a', '\n', '"', '/*', '*/', '//', '\\', '{', ']', '`', '${', 'é🙂', '\n\n']

describe('Many edits at once', () => {
  it('shares the left chunk when overwriting at a boundary and keeps forward edits together', () => {
    const source = 'a'.repeat(CHUNK_SIZE * 2)
    const before = Text.of(source, json)
    const insert = before.create('b')
    const left = leavesOf(before)[0]
    let text = before
    for (let i = 0; i < 2 * MERGE_SIZE; i++) {
      const from = CHUNK_SIZE + i
      text = text.replace(from, from + 1, insert)
      if (!i) expect(leavesOf(text)[0]).toBe(left)
    }
    expect(leavesOf(text).length).toBeLessThan(8)
    expect(text.slice(CHUNK_SIZE, CHUNK_SIZE + 2 * MERGE_SIZE)).toBe('b'.repeat(2 * MERGE_SIZE))
    expect(before.toString()).toBe(source)
  })

  it.each([
    ['json', json],
    ['javascript', javascript],
    ['no language', noLexer]
  ])(
    'match a string through random rounds, undo and redo in %s',
    (_, lexer) => {
      for (let seed = 1; seed <= 10; seed++) {
        const next = random(seed)
        const line = ['{"key": [1, "🙂"]}, // note\n', '\n', '/* no newline */ '][seed % 3]!
        let source = line.repeat(Math.ceil(next(4 * CHUNK_SIZE) / line.length))
        let text = Text.of(source, lexer)
        const history: { source: string; text: Text; inverse: readonly Change[] }[] = []
        for (let round = 0; round < 12; round++) {
          // Places where leaves meet are the interesting ones.
          const edges = [0]
          for (const { length } of leavesOf(text)) edges.push(edges.at(-1)! + length)
          const spacing = [0, 3, 80, MERGE_SIZE, MERGE_SIZE + 1, 9000][next(6)]!
          const changes: Change[] = []
          let end = 0
          for (let count = 1 + next(60); count > 0; count--) {
            const edge = next(4) ? undefined : edges.find(at => at >= end)
            const from = Math.min(source.length, edge ?? end + next(spacing + 1))
            const length = next(12) ? next(5) : next(2) ? next(2000) : next(2 * CHUNK_SIZE)
            let to = Math.min(source.length, from + length)
            if (!next(8)) to = edges.find(at => at >= from) ?? to
            let insert = PIECES[next(PIECES.length)]!
            if (!next(15)) insert = insert.repeat([600, 1024, 1025, CHUNK_SIZE][next(4)]!)
            // Not every caller has the lexer of the text at hand.
            changes.push({ from, to, insert: next(3) ? text.create(insert) : Text.of(insert) })
            end = to
          }
          history.push({ source, text, inverse: invertChanges(text, changes) })
          source = splice(source, changes)
          text = text.edit(changes)
          expect(text['root'] ? checkTree(text['root'], lexer) : '').toBe(source)
          const starts = [0]
          for (let at = source.indexOf('\n'); at >= 0; at = source.indexOf('\n', at + 1))
            starts.push(at + 1)
          expect(text.lines).toBe(starts.length)
          const fresh = text.create('').append(Text.of(source, lexer))
          for (let count = 0; count < 5; count++) {
            const at = next(source.length + 1)
            const number = next(starts.length)
            expect(text.lineStart(number)).toBe(starts[number])
            expect(text.lineAt(at)).toBe(starts.findLastIndex(start => start <= at))
            expect(text.stateAt(at)).toBe(lexer.advance(source, 0, at, 0))
            if (lexer.findBrackets) expect(text.depthAt(at)).toBe(fresh.depthAt(at))
            const to = at + next(source.length - at + 1)
            expect(text.cut(at, to).toString()).toBe(source.slice(at, to))
          }
        }
        const last = text
        const redo: (readonly Change[])[] = []
        for (const step of history.toReversed()) {
          redo.push(invertChanges(text, step.inverse))
          text = text.edit(step.inverse)
          expect(text.toString()).toBe(step.source)
          // The version from before the edit is still the same.
          if (step.text['root']) expect(checkTree(step.text['root'], lexer)).toBe(step.source)
        }
        for (const changes of redo.toReversed()) text = text.edit(changes)
        expect(text.toString()).toBe(last.toString())
        if (text['root']) checkTree(text['root'], lexer)
      }
    },
    60_000
  )

  it('shares every leaf without an edit, and reads each of the others once', () => {
    let scanned = 0
    const lexer: Lexer = { ...json, scan: part => ((scanned += part.length), json.scan!(part)) }
    const text = Text.of('{"a": 1},\n'.repeat(60_000), lexer)
    const before = leavesOf(text)
    const insert = text.create('22')
    const starts = Array.from({ length: 500 }, (_, index) => CHUNK_SIZE * 3 + index * 100)
    scanned = 0
    const after = text.edit(starts.map(from => ({ from, to: from + 1, insert })))
    const kept = new Set<unknown>(before)
    const made = leavesOf(after).filter(leaf => !kept.has(leaf))
    expect(before.length - (leavesOf(after).length - made.length)).toBeLessThanOrEqual(3)
    expect(scanned).toBe(made.reduce((sum, { length }) => sum + length, 0))
  })

  it('keeps the leaves where they were when the length does not change', () => {
    const text = Text.of('{"a": 1},\n'.repeat(60_000), json)
    const insert = text.create('2')
    const changes = Array.from({ length: 60_000 }, (_, index) => {
      const from = index * 10 + 6
      return { from, to: from + 1, insert }
    })
    // What follows the last edit can be a leaf of its own.
    const lengths = (value: Text) =>
      leavesOf(value)
        .map(({ length }) => length)
        .slice(0, 18)
    expect(lengths(text.edit(changes))).toEqual(lengths(text))
  })

  it('does not fragment while several carets type, near and far apart', () => {
    for (const distance of [100, 1500, 50_000]) {
      const count = 5
      let source = 'x\n'.repeat(200_000)
      let text = Text.of(source, json)
      const { length } = leavesOf(text)
      const insert = text.create('a')
      for (let key = 0; key < 3000; key++) {
        const changes = Array.from({ length: count }, (_, index) => {
          const from = 1000 + index * (distance + key) + key
          return { from, to: from, insert }
        })
        source = splice(source, changes)
        text = text.edit(changes)
      }
      expect(checkTree(text['root']!, json)).toBe(source)
      expect(leavesOf(text).length).toBeLessThan(length + count * 6)
    }
  })

  it('takes edits of an empty text and an edit of everything', () => {
    const empty = Text.of('', json)
    const insert = Text.of('a\n')
    const text = empty.edit([
      { from: 0, to: 0, insert },
      { from: 0, to: 0, insert }
    ])
    expect(checkTree(text['root']!, json)).toBe('a\na\n')
    expect(text.edit([{ from: 0, to: 4, insert: empty }]).length).toBe(0)
    expect(text.edit([]).toString()).toBe('a\na\n')
  })

  it('keeps edits and pending newlines separate when the lexer edits other text', () => {
    let nested = false
    const lexer: Lexer = {
      ...json,
      scan(part) {
        if (nested) {
          const other = Text.of('abcdef\n')
          expect(other.replace(1, 2, other.create('X')).toString()).toBe('aXcdef\n')
        }
        return json.scan!(part)
      }
    }
    const before = Text.of('1\n2\n3', lexer)
    const insert = Text.of('42')
    nested = true
    const result = before.edit([
      { from: 2, to: 3, insert },
      { from: 4, to: 5, insert }
    ])
    expect(result.toString()).toBe('1\n42\n42')
    expect(result.lineStart(1)).toBe(2)
    expect(result.lineStart(2)).toBe(5)
  })

  it('works again after a lexer has thrown', () => {
    let fails = false
    const lexer: Lexer = {
      ...json,
      scan(part) {
        if (fails) throw new Error('Broken lexer')
        return json.scan!(part)
      }
    }
    const text = Text.of('a\n'.repeat(5000), lexer)
    const insert = text.create('\nbc')
    const edits = [10, 20].map(from => ({ from, to: from + 1, insert }))
    fails = true
    expect(() => text.edit(edits)).toThrow('Broken lexer')
    fails = false
    expect(checkTree(text.edit(edits)['root']!, lexer)).toBe(splice(text.toString(), edits))
  })
})
