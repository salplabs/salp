import type { Diagnostic } from 'vscode-languageserver-protocol'
import { describe, expect, it } from 'vite-plus/test'
import {
  groupProblems,
  listProblems,
  type ProblemDiagnostic,
  type ProblemList,
  type ProblemProvider
} from './problems'
import { problemsOf, ProblemTable } from './problemTable'

const at = (line: number) => ({ start: { line, character: 0 }, end: { line, character: 1 } })
const problem = (severity: 1 | 2 | 3 | 4, line = 0, more = {}): ProblemDiagnostic & Diagnostic => ({
  severity,
  message: `line ${line}`,
  range: at(line),
  ...more
})
const IGNORE = { code: 'std/check/unused-ignore' }

describe('ProblemTable', () => {
  it('adds and clears 300,000 problems in one file', () => {
    const table = new ProblemTable()
    const path = 'BP/large.json'
    const problems = Array<ProblemDiagnostic>(300_000).fill(problem(2))
    problems[299_999] = problem(1, 299_999)
    table.set('language', path, problems)
    expect(table.summary(path)).toEqual({ severity: 1, count: problems.length })
    expect(table.totals).toEqual({ errors: 1, warnings: 299_999, infos: 0 })
    table.set('language', path, [])
    expect(table.size).toBe(0)
    expect(table.summary('BP')).toBeUndefined()
    expect(table.totals).toEqual({ errors: 0, warnings: 0, infos: 0 })
    expect(table.counts.sources.language).toBe(0)
  })

  it('sums up errors and warnings of files and the folders around them', () => {
    const table = new ProblemTable()
    table.set('language', 'BP/entities/zombie.json', [problem(1), problem(2)])
    table.set('language', 'BP/functions/main.mcfunction', [problem(3), problem(4)])
    table.set('build', 'RP/textures/a.png', [problem(2)])
    table.set('minecraft', '', [problem(1)])
    expect(table.summary('BP/entities/zombie.json')).toEqual({ severity: 1, count: 2 })
    expect(table.summary('BP/entities')).toEqual({ severity: 1, count: 2 })
    expect(table.summary('BP')).toEqual({ severity: 1, count: 2 })
    expect(table.summary('RP/textures')).toEqual({ severity: 2, count: 1 })
    // Infos and hints do not decorate the explorer.
    expect(table.summary('BP/functions/main.mcfunction')).toBeUndefined()
    expect(table.summary('BP/functions')).toBeUndefined()
    expect(table.summary('')).toBeUndefined()
    expect(table.totals).toEqual({ errors: 2, warnings: 2, infos: 2 })
  })

  it('counts in a new folder also when the table has to grow for it', () => {
    for (let files = 60; files < 66; files++) {
      const table = new ProblemTable()
      for (let at = 0; at < files; at++) table.set('language', `${at}.json`, [problem(1)])
      table.set('language', 'new/bad.json', [problem(1)])
      expect(table.summary('new')).toEqual({ severity: 1, count: 1 })
    }
  })

  it('leaves findings from earlier loads out of every number', () => {
    const table = new ProblemTable()
    table.set('minecraft', 'BP/a.json', [problem(1, 0, { stale: true }), problem(2)])
    table.set('minecraft', 'BP/b.json', [problem(1, 0, { stale: true })])
    expect(table.summary('BP/a.json')).toEqual({ severity: 2, count: 1 })
    expect(table.summary('BP/b.json')).toBeUndefined()
    expect(table.size).toBe(2)
  })

  it('says when a file has more or fewer problems, and not when they only move', () => {
    const table = new ProblemTable()
    const changes = (problems: ProblemDiagnostic[]) => {
      const { revision, tallyRevision } = table
      table.set('language', 'a.json', problems)
      return [table.revision !== revision, table.tallyRevision !== tallyRevision]
    }
    expect(changes([])).toEqual([false, false])
    expect(changes([problem(1)])).toEqual([true, true])
    expect(changes([problem(1, 7)])).toEqual([true, false])
    expect(changes([problem(2, 7)])).toEqual([true, true])
    expect(changes([])).toEqual([true, true])
  })

  it('reads one file when one of ten thousand changes', () => {
    const table = new ProblemTable()
    let reads = 0
    const counted = () => {
      const item = problem(1)
      Object.defineProperty(item, 'severity', { get: () => (reads++, 1) })
      return item
    }
    for (let file = 0; file < 10_000; file++)
      table.set('language', `BP/${file % 100}/${file}.json`, [counted()])
    reads = 0
    table.set('language', 'BP/7/107.json', [counted(), counted()])
    expect(reads).toBe(2)
    expect(table.totals.errors).toBe(10_001)
    expect(table.summary('BP/7')).toEqual({ severity: 1, count: 101 })
    expect(table.summary('BP')).toEqual({ severity: 1, count: 10_001 })
  })

  it('has what a merge of all lists has after thousands of changes', () => {
    let seed = 13
    const random = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit
    // `BP/a` is a file for one source and a folder for others.
    const paths = ['', 'a.json', 'BP/a', 'BP/a/b.json', 'BP/a/c.json', 'BP/d.json', '/x', 'BP/é/f']
    const sources = ['language', 'lint', 'build', 'minecraft'] as const
    const lists: Record<ProblemProvider, Map<string, ProblemDiagnostic[]>> = {
      language: new Map(),
      lint: new Map(),
      build: new Map(),
      minecraft: new Map()
    }
    const some = (source: ProblemProvider) =>
      Array.from({ length: random(4) }, () =>
        problem((random(4) + 1) as 1, random(2), {
          ...(random(3) ? {} : IGNORE),
          ...(source !== 'minecraft' || random(4) ? {} : { stale: true })
        })
      )
    const table = new ProblemTable()
    const filters = [{}, { hidden: new Set([2]) }, { text: 'line 1' }]
    const followed: ProblemList[] = []
    const check = () => {
      const files = new Map<string, ProblemDiagnostic[]>()
      for (const path of paths) {
        const reported = lists.language.get(path)?.filter(({ code }) => code === IGNORE.code) ?? []
        const lint = lists.lint
          .get(path)
          ?.filter(
            item =>
              item.code !== IGNORE.code ||
              !reported.some(({ range }) => range!.start.line === item.range!.start.line)
          )
        const all = [
          lists.language.get(path),
          lint,
          lists.build.get(path),
          lists.minecraft.get(path)
        ].flatMap(list => list ?? [])
        if (all.length) files.set(path, all)
      }
      const shown = problemsOf(table)
      for (const path of paths) {
        const known = lists.language.get(path)
        expect(table.languageProblems(path)).toEqual(known?.length ? known : undefined)
      }
      expect(new Map(shown)).toEqual(files)
      expect(shown.size).toBe(files.size)
      const count = (severities: number[], within: (path: string) => boolean) =>
        [...files]
          .filter(([path]) => within(path))
          .flatMap(([, items]) => items)
          .filter(item => !item.stale && severities.includes(item.severity!)).length
      expect(table.totals).toEqual({
        errors: count([1], () => true),
        warnings: count([2], () => true),
        infos: count([3, 4], () => true)
      })
      const all = [...files.values()].flat()
      expect(table.counts.severities).toEqual([
        0,
        all.filter(item => item.severity === 1).length,
        all.filter(item => item.severity === 2).length,
        all.filter(item => item.severity! > 2).length
      ])
      for (const [index, filter] of filters.entries()) {
        // Some changes pass before the list follows.
        if (random(3)) continue
        const list = (followed[index] = listProblems(shown, filter, followed[index]))
        expect(list.groups).toEqual(groupProblems(files, filter))
      }
      for (const path of [...paths, 'BP', 'BP/é', 'none']) {
        const within = (file: string) =>
          files.has(path) ? file === path : file.startsWith(`${path}/`)
        const errors = path ? count([1], within) : 0
        const warnings = path ? count([2], within) : 0
        expect(table.summary(path)).toEqual(
          errors + warnings ? { severity: errors ? 1 : 2, count: errors + warnings } : undefined
        )
      }
    }
    for (let step = 0; step < 3000; step++) {
      const source = sources[random(4)]!
      if (!random(40)) {
        lists[source] = new Map()
        if (source === 'language') table.clear(source)
        else table.replace(source, lists[source])
      } else if (source === 'language') {
        const path = paths[random(paths.length)]!
        const list = some(source)
        if (list.length) lists.language.set(path, list)
        else lists.language.delete(path)
        table.set(source, path, list)
      } else {
        const next = new Map(lists[source])
        const path = paths[random(paths.length)]!
        if (random(3)) next.set(path, some(source))
        else next.delete(path)
        lists[source] = next
        table.replace(source, next)
      }
      check()
    }
  })
  it('counts the problems of each source, with those from earlier loads', () => {
    const table = new ProblemTable()
    table.set('language', 'a.json', [problem(1), problem(4)])
    table.set('lint', 'a.json', [problem(2, 0, { provider: 'lint' })])
    table.set('minecraft', 'b.json', [problem(1, 0, { provider: 'minecraft', stale: true })])
    expect(table.counts).toEqual({
      severities: [0, 2, 1, 1],
      sources: { language: 2, lint: 1, build: 0, minecraft: 1 }
    })
    table.set('language', 'a.json', [problem(2)])
    table.set('minecraft', 'b.json', undefined)
    expect(table.counts).toEqual({
      severities: [0, 0, 2, 0],
      sources: { language: 1, lint: 1, build: 0, minecraft: 0 }
    })
  })

  it('makes a new group only for the file that changed', () => {
    const table = new ProblemTable()
    for (const path of ['a.json', 'b.json', 'c.json']) table.set('language', path, [problem(2)])
    const filter = {}
    const before = listProblems(problemsOf(table), filter)
    table.set('language', 'c.json', [problem(1)])
    const { groups } = listProblems(problemsOf(table), filter, before)
    expect(groups.map(group => group.path)).toEqual(['c.json', 'a.json', 'b.json'])
    expect(groups.slice(1)).toEqual(before.groups.slice(0, 2))
    expect(groups[1]).toBe(before.groups[0])
    expect(groups[2]).toBe(before.groups[1])
  })
})
