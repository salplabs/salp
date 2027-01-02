import { NONE } from '@salplabs/json-source/tape'
import { EditorDocument, singleSelection } from '@salplabs/pegea/document'
import { describe, expect, it } from 'vite-plus/test'
import { FormDocument, type FormOptions } from './formDocument'
import { emptyFormSchema, type FormSchema } from './formSchema'
import type { FormIssue } from './formValidation'
import { ABSENT, PROBLEM } from './rows'
import { StringMatches } from './textSearch'

const SOURCE = `{
  // The file format
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "salp:test", "is_summonable": true },
    "components": {
      "minecraft:health": { "value": 20, "max": 20 },
      "minecraft:scale": { "value": 1.5 },
      "minecraft:type_family": { "family": ["mob", "animal"] }
    }
  }
}`

function form(source: string | object = SOURCE, options?: FormOptions) {
  const text = typeof source === 'string' ? source : JSON.stringify(source, null, 2)
  const document = new EditorDocument(text)
  return { document, form: new FormDocument(document, options) }
}

const NOWHERE = singleSelection(0)
const undo = (document: EditorDocument) => document.history.undo(document, NOWHERE)
const redo = (document: EditorDocument) => document.history.redo(document, NOWHERE)

/** The rows as somebody would read them. */
function lines(form: FormDocument): string[] {
  return Array.from({ length: form.rows.count }, (_, row) => {
    const indent = ' '.repeat(form.rows.depth[row]!)
    const kind = form.rows.kind[row]
    const wrong = form.problemsOf(row).map(problem => `! ${form.problems[problem]!.issue.message}`)
    if (kind === PROBLEM) return indent + wrong[0]
    return [`${indent}${kind === ABSENT ? '+' : ''}${form.label(row)}`, ...wrong].join(' ')
  })
}

const row = (form: FormDocument, pointer: string) => form.rows.of(form.tape.find(pointer))

function activate(form: FormDocument, pointer: string) {
  form.reveal(form.tape.find(pointer))
}

function schema(properties: Record<string, Partial<FormSchema> & { required?: boolean }>) {
  return emptyFormSchema({
    types: ['object'],
    properties: Object.entries(properties).map(([name, { required = false, ...overrides }]) => ({
      name,
      required,
      schema: emptyFormSchema(overrides)
    }))
  })
}

function setModel(form: FormDocument, pointer: string, model: FormSchema) {
  const ids = form.wanted(0, form.rows.count - 1)
  const id = ids.find(id => form.values.entryOf(id) === form.tape.find(pointer))
  form.setModels([id!], [model], form.document.version)
}

describe('listing', () => {
  it('opens a small file by itself', () => {
    expect(lines(form().form)).toEqual([
      'Format version',
      'Entity',
      ' Description',
      '  Identifier',
      '  Is summonable',
      ' Components',
      '  Health',
      '   Value',
      '   Max',
      '  Scale',
      '   Value',
      '  Type family',
      '   Family',
      '    1',
      '    2'
    ])
  })

  it('keeps a large file closed where it would fill more than a screen', () => {
    const items = Array.from({ length: 500 }, (_, index) => ({ index }))
    expect(lines(form({ name: 'a', items }).form)).toEqual(['Name', 'Items'])
  })

  it('opens what was open the last time', () => {
    const first = form().form
    first.setOpen(first.tape.find('/minecraft:entity/components'), false)
    const open = first.openPointers()
    expect(lines(form(SOURCE, { open }).form)).toEqual(lines(first))
  })

  it('shows a part of a file', () => {
    const root = '/minecraft:entity/components/minecraft:health'
    expect(lines(form(SOURCE, { root }).form)).toEqual(['Value', 'Max'])
    const { form: single } = form(SOURCE, { root: `${root}/value` })
    expect(lines(single)).toEqual(['Value'])
    expect(single.value(0)).toBe(20)
  })

  it('widens to the groups around that part', () => {
    const components = '/minecraft:entity/components'
    const root = `${components}/minecraft:health`
    const { form: it } = form(SOURCE, { root, outermost: '/minecraft:entity' })
    expect(lines(it)).toEqual(['Health', ' Value', ' Max'])
    it.activate(2)
    expect(it.isRemovable(it.root)).toBe(false)
    expect(it.widen()).toBe(true)
    expect(lines(it)).toEqual([
      'Components',
      ' Health',
      '  Value',
      '  Max',
      ' Scale',
      ' Type family'
    ])
    // Everything stays as it is, and what was the root is a member like any other now.
    expect(it.label(it.active)).toBe('Max')
    expect(it.isRemovable(it.rows.entry[1]!)).toBe(true)
    expect(it.widen()).toBe(true)
    expect(it.label(0)).toBe('Entity')
    expect(it.canWiden).toBe(false)
    expect(it.widen()).toBe(false)
    it.addMember(it.tape.find(components), 'minecraft:rideable', {})
    expect(it.label(it.active)).toBe('Rideable')
    expect(it.tape.find(`${components}/minecraft:rideable`)).not.toBe(NONE)
  })

  it('widens from an item or a simple value, and only where it may', () => {
    const list = { list: [{ a: 1 }, { a: 2 }], pair: [1, 2] }
    const item = form(list, { root: '/list/1', outermost: '' }).form
    expect(lines(item)).toEqual(['2', ' A'])
    item.widen()
    expect(lines(item)).toEqual(['List', ' 1', ' 2', '  A'])
    const single = form(list, { root: '/list/1/a', outermost: '/list' }).form
    expect(lines(single)).toEqual(['A'])
    single.widen()
    expect(lines(single)).toEqual(['2', ' A'])
    expect(form(list, { root: '/pair', outermost: '/list' }).form.canWiden).toBe(false)
    expect(form(list, { root: '/pair' }).form.canWiden).toBe(false)
  })

  it('keeps a restored page inside the root when a sibling shares its prefix', () => {
    const { form: paged } = form(
      { a: { x: 1 }, ab: { y: 2 } },
      {
        root: '/a',
        page: '/ab',
        isPaged: true
      }
    )
    expect(paged.pagePointer).toBe('/a')
    expect(lines(paged)).toEqual(['X'])
  })

  it('falls back to the nearest surviving group of a restored page', () => {
    const { form: paged } = form({ a: { x: 1 } }, { isPaged: true, page: '/a/x/gone' })
    expect(paged.pagePointer).toBe('/a')
    expect(lines(paged)).toEqual(['X'])
  })

  it('shows one group at a time on a page', () => {
    const { form: paged, document } = form(SOURCE, { isPaged: true })
    expect(lines(paged)).toEqual(['Format version', 'Entity'])
    paged.enter(paged.tape.find('/minecraft:entity/components'))
    expect(lines(paged)).toEqual(['Health', 'Scale', 'Type family'])
    expect(paged.leave()).toBe(true)
    expect(paged.label(paged.active)).toBe('Components')
    paged.enter(paged.tape.find('/minecraft:entity/components/minecraft:health'))
    // The page goes to what is left when somebody removes it in the text.
    const text = document.text.toString()
    const from = text.indexOf('"minecraft:health"')
    const to = text.indexOf('"minecraft:scale"')
    document.edit({ changes: [{ from, to, insert: document.text.create('') }] })
    expect(paged.pagePointer).toBe('/minecraft:entity/components')
  })
})

describe('schemas', () => {
  it('lists what is missing, and everything on request', () => {
    const { form: view } = form({ a: 1 })
    setModel(
      view,
      '',
      schema({ a: { title: 'First' }, b: { required: true }, c: {}, d: { hidden: true } })
    )
    expect(lines(view)).toEqual(['First', '+B'])
    view.showsAll = true
    view.setQuery('c')
    expect(lines(view)).toEqual(['+C'])
    view.setQuery('')
    expect(lines(view)).toEqual(['First', '+B', '+C'])
    expect(view.candidates(0).map(({ name }) => name)).toEqual(['b', 'c'])
  })

  it('asks again after an edit, but only for what is visible', () => {
    const { form: view } = form({ a: { b: 1 }, c: { d: 1 } })
    view.setOpen(view.tape.find('/c'), false)
    const ids = view.wanted(0, 10)
    expect(ids.map(id => view.tape.pointer(view.values.entryOf(id))).sort()).toEqual(['', '/a'])
    view.setModels(ids, [null, null], view.document.version)
    expect(view.wanted(0, 10)).toEqual([])
    view.commit(row(view, '/a/b'), 2)
    expect(view.wanted(0, 10)).toHaveLength(2)
  })

  it('writes a missing setting when it gets a value', () => {
    const { form: view, document } = form('{\n  "a": 1\n}')
    setModel(view, '', schema({ b: { required: true, types: ['string'] } }))
    view.activate(1)
    expect(view.commit(1, 'x')).toBe(true)
    expect(document.text.toString()).toBe('{\n  "a": 1,\n  "b": "x"\n}')
    expect(view.nameOf(view.active)).toBe('b')
  })

  it('keeps small lists of numbers in one row', () => {
    const { form: view } = form({ size: [1, 2, 3] })
    const three = { min_items: 3, max_items: 3 }
    setModel(view, '', schema({ size: { types: ['array'], constraints: three } }))
    expect(lines(view)).toEqual(['Size'])
  })
})

describe('following an edit', () => {
  it('turns a list into numbers of one row, and back', () => {
    const { form: view, document } = form('{"size": [1, 2]}', { open: ['', '/size'] })
    const pair = { min_items: 2, max_items: 2 }
    setModel(view, '', schema({ size: { types: ['array'], constraints: pair } }))
    expect(view.rows.count).toBe(1)
    const write = (from: number, to: number, insert: string) =>
      document.edit({ changes: [{ from, to, insert: document.text.create(insert) }] })
    write(10, 11, 'true')
    expect(view.rows.count).toBe(3)
    write(10, 14, '1')
    expect(view.rows.count).toBe(1)
  })

  it('catches up after a pause', () => {
    const { form: view, document } = form()
    view.setOpen(view.tape.find('/minecraft:entity/description'), false)
    const before = lines(view)
    view.pause()
    const text = document.text.toString()
    const at = text.indexOf('"minecraft:scale"')
    document.edit({ changes: [{ from: at, to: at, insert: document.text.create('"new": 1, ') }] })
    expect(lines(view)).toEqual(before)
    view.resume()
    expect(lines(view)).toEqual(before.toSpliced(before.indexOf('  Scale'), 0, '  New'))
    undo(document)
    expect(lines(view)).toEqual(before)
  })

  it('offers what is missing everywhere, unless that is too much', () => {
    const items = Object.fromEntries(Array.from({ length: 40 }, (_, at) => [`g${at}`, { a: 1 }]))
    const { form: view } = form(items)
    view.setOpen(0, true, true)
    const many = Object.fromEntries(Array.from({ length: 6 }, (_, at) => [`extra_${at}`, {}]))
    const ids = view.wanted(0, 200)
    view.setModels(
      ids,
      ids.map(id => (view.values.entryOf(id) ? schema(many) : null)),
      0
    )
    const offered = () => lines(view).filter(line => line.includes('+')).length
    view.setQuery('extra_1')
    expect(offered()).toBe(40)
    view.setQuery('')
    view.activate(row(view, '/g3/a'))
    view.setQuery('extra')
    expect(offered()).toBe(6)
  })
})

describe('problems', () => {
  it('leaves them to the row of their value, and counts those in closed groups', () => {
    const { form: view } = form()
    const issue = (message: string) => [{ message, severity: 'error' as const }]
    const health = '/minecraft:entity/components/minecraft:health'
    view.setIssues(
      new Map([
        [`${health}/value`, issue('Too low')],
        [`${health}/min`, issue('Missing')]
      ])
    )
    expect(lines(view).slice(6, 9)).toEqual(['  Health ! Missing', '   Value ! Too low', '   Max'])
    expect(view.problemsInside(view.tape.find('/minecraft:entity'))).toBe(2)
    expect(view.tape.pointer(view.nextProblem())).toBe(health)
  })
})

describe('search', () => {
  it('finds names as they look and as they are, and values', () => {
    const { form: view } = form()
    view.setQuery('type fam')
    expect(lines(view)).toEqual([
      'Entity',
      ' Components',
      '  Type family',
      '   Family',
      '    1',
      '    2'
    ])
    view.setQuery('type_fam')
    expect(lines(view)).toHaveLength(6)
    view.setQuery('ANIMAL')
    expect(lines(view).at(-1)).toBe('    2')
    view.setQuery('the file format')
    expect(lines(view)).toEqual([])
    view.setQuery('')
    expect(lines(view)).toHaveLength(15)
  })

  it('lists only the matches on a page', () => {
    const { form: view } = form(SOURCE, { isPaged: true })
    view.setQuery('value')
    expect(lines(view)).toEqual(['Value', 'Value'])
    view.reveal(view.rows.entry[0]!)
  })
})

describe('edits', () => {
  it('leaves every row where it is when only a value changes', () => {
    const { form: view, document } = form()
    const shapes: boolean[] = []
    view.subscribe(isSameShape => shapes.push(isSameShape))
    view.commit(row(view, '/format_version'), '1.21.50')
    expect(shapes).toEqual([true])
    expect(document.text.toString()).toBe(SOURCE.replace('1.21.0', '1.21.50'))
  })

  it('writes into everything that is selected, as one step', () => {
    const { form: view, document } = form()
    const value = view.tape.find('/minecraft:entity/components/minecraft:health/value')
    view.values.setSelected(value, true)
    view.values.setSelected(
      view.tape.find('/minecraft:entity/components/minecraft:health/max'),
      true
    )
    view.commit(view.rows.of(value), 40)
    expect(document.text.toString()).toBe(
      SOURCE.replace('"value": 20, "max": 20', '"value": 40, "max": 40')
    )
    undo(document)
    expect(document.text.toString()).toBe(SOURCE)
  })

  it('selects the same setting everywhere', () => {
    const { form: view } = form([{ at: { x: 1 } }, { at: { x: 2 } }, { to: { x: 3 } }])
    expect(view.selectAlike(view.tape.find('/0/at/x'))).toBe(2)
  })

  it('moves what is open along with a value', () => {
    const { form: view, document } = form()
    const components = '/minecraft:entity/components'
    view.setOpen(view.tape.find(`${components}/minecraft:scale`), false)
    activate(view, `${components}/minecraft:health`)
    expect(view.move(1)).toBe(true)
    expect(view.label(view.active)).toBe('Health')
    expect(lines(view).slice(5, 10)).toEqual([
      ' Components',
      '  Scale',
      '  Health',
      '   Value',
      '   Max'
    ])
    expect(JSON.parse(document.text.toString().replace(/\/\/.*/g, ''))).toEqual(
      JSON.parse(SOURCE.replace(/\/\/.*/g, ''))
    )
  })

  it('makes the next row active when one is removed', () => {
    const { form: view } = form()
    activate(view, '/minecraft:entity/components/minecraft:health')
    view.remove()
    expect(view.label(view.active)).toBe('Scale')
  })

  it('duplicates, renames and adds', () => {
    const { form: view, document } = form('{\n  "a": 1,\n  "list": [1]\n}')
    activate(view, '/a')
    view.duplicate()
    view.rename(view.tape.find('/a_2'), 'b')
    expect(view.rename(view.tape.find('/b'), 'a')).toBe(false)
    const list = view.tape.find('/list')
    view.addMember(list, null, view.itemStarter(list))
    expect(view.nameOf(view.active)).toBe('1')
    expect(document.text.toString()).toBe('{\n  "a": 1,\n  "b": 1,\n  "list": [1, 0]\n}')
  })

  it('takes copies back', () => {
    const { form: view, document } = form('{\n  "a": { "x": 1 },\n  "b": {}\n}')
    activate(view, '/a/x')
    expect(view.copy()).toBe('1')
    activate(view, '/a')
    const copy = view.copy()!
    expect(JSON.parse(copy)).toEqual({ a: { x: 1 } })
    activate(view, '/b')
    view.paste(copy)
    expect(JSON.parse(document.text.toString()).b).toEqual({ a: { x: 1 } })
  })

  const text = (document: EditorDocument) => document.text.toString()

  it('takes comments along, and a text stays one', () => {
    const { form: view, document } = form(
      '{\n  "a": {\n    // why\n    "x": 1\n  },\n  "b": {},\n  "c": "12",\n  "d": "",\n  "e": 0\n}'
    )
    activate(view, '/a')
    const copy = view.copy()!
    activate(view, '/b')
    view.paste(copy)
    expect(text(document)).toContain('"b": {\n    "a": {\n      // why\n      "x": 1\n    }\n  }')
    activate(view, '/c')
    const twelve = view.copy()!
    activate(view, '/d')
    view.paste(twelve)
    activate(view, '/e')
    view.paste(twelve)
    expect(text(document)).toContain('"d": "12",\n  "e": 12')
  })

  it('loses nothing of what is cut', () => {
    const { form: view, document } = form({
      a: { x: 1 },
      b: { x: 2 },
      c: { d: [[1, 2], 3] },
      e: []
    })
    view.selectAlike(view.tape.find('/a/x'))
    view.values.setSelected(view.tape.find('/b/x'), true)
    expect(JSON.parse(view.copy(true)!)).toEqual([{ x: 1 }, { x: 2 }])
    view.values.clearSelection()
    activate(view, '/a/x')
    expect(JSON.parse(view.copy(true)!)).toEqual({ x: 1 })
    activate(view, '/c/d/0')
    const list = view.copy(true)!
    activate(view, '/e')
    view.paste(list)
    expect(JSON.parse(text(document)).e).toEqual([[1, 2]])
  })

  it('gives numbers that share a row what is wrong with each of them', () => {
    const { form: view } = form({ size: [1, 20, 30], b: 2 }, { open: [''] })
    setModel(view, '', schema({ size: { constraints: { min_items: 3, max_items: 3 } } }))
    const issue = (message: string) => [{ message, severity: 'warning' as const }]
    view.setIssues(
      new Map([
        ['/size/1', issue('A')],
        ['/size/2', issue('B')],
        ['/b', [{ message: 'C', severity: 'error' as const }, ...issue('D')]]
      ])
    )
    expect(lines(view)).toEqual(['Size ! A ! B', 'B ! C ! D'])
    expect([0, 1].map(row => view.severityOf(row))).toEqual(['warning', 'error'])
    const visited = [1, 2, 3].map(() => view.reveal(view.nextProblem()))
    expect(visited).toEqual([0, 1, 0])
  })

  it('goes on from a problem of the whole file to the next one', () => {
    const { form: view } = form({ a: 1, b: 2 })
    const issue = (message: string) => [{ message, severity: 'error' as const }]
    view.setIssues(
      new Map([
        ['', [...issue('A'), ...issue('A2')]],
        ['/b', issue('B')]
      ])
    )
    view.reveal(view.nextProblem())
    expect(view.active).toBe(0)
    view.reveal(view.nextProblem())
    expect(view.active).toBe(row(view, '/b'))
    view.reveal(view.nextProblem())
    expect(view.active).toBe(0)
  })

  it('goes on from a problem of the whole file below a comment', () => {
    const { form: view } = form('// note\n{"a": 1, "b": 2}', { comments: true })
    view.setIssues(
      new Map(['', '/b'].map(at => [at, [{ message: 'Wrong', severity: 'error' as const }]]))
    )
    const visited = [1, 2, 3].map(() => view.reveal(view.nextProblem()))
    expect(visited).toEqual([1, row(view, '/b'), 1])
  })

  it('never gives an answer to a value that came after the question', () => {
    const { form: view, document } = form({ a: { x: 1 }, b: { y: 1 } })
    const wanted = view.wanted(0, 10)
    const asked = wanted.find(handle => view.values.entryOf(handle) === view.tape.find('/a'))!
    view.remove([view.tape.find('/a')])
    view.addMember(0, 'c', { z: 1 })
    expect(view.values.entryOf(asked)).toBe(NONE)
    view.setModels([asked], [schema({ wrong: { required: true } })], document.version)
    expect(lines(view)).not.toContain('+Wrong')
  })

  it('remembers what is open while it makes room for more', () => {
    const groups = Object.fromEntries(Array.from({ length: 300 }, (_, at) => [`g${at}`, { a: 1 }]))
    const { form: view } = form(groups, { open: Object.keys(groups).map(name => `/${name}`) })
    expect(view.rows.count).toBe(600)
    expect(view.openPointers()).toHaveLength(300)
    view.setOpen(0, false, true)
    view.selectRange(0, view.rows.count - 1)
    expect(view.targets()).toHaveLength(300)
  })

  it('shows deep groups', () => {
    let deep: object = { end: 1 }
    const open: string[] = []
    for (let level = 0; level < 300; level++) {
      deep = { a: deep }
      open.push(`${open.at(-1) ?? ''}/a`)
    }
    const { form: view } = form(JSON.stringify(deep), { open })
    expect(view.rows.depth[300]).toBe(300)
    expect(view.rows.after(299)).toBe(301)
  })

  it('keeps fixed members at the root', () => {
    const { form: view } = form({ a: { b: 1 } }, { isRootFixed: true })
    expect(view.isRemovable(view.tape.find('/a'))).toBe(false)
    expect(view.isRemovable(view.tape.find('/a/b'))).toBe(true)
    expect(view.canAdd(0)).toBe(false)
  })

  it('waits while the text is broken', () => {
    const { form: view, document } = form('{"a": 1}')
    document.edit({ changes: [{ from: 7, to: 8, insert: document.text.create('') }] })
    expect(view.isBroken).toBe(true)
    expect(view.canEdit).toBe(false)
    expect(lines(view)).toEqual(['A'])
    undo(document)
    expect(view.canEdit).toBe(true)
  })
})

/** Always the same numbers, so that a failure can be repeated. */
function random(seed: number) {
  return (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647
    return seed % below
  }
}

/** Everything that rows know, so that a list that was changed can be compared with a new one. */
function columns({ rows, tape }: FormDocument) {
  return Array.from({ length: rows.count }, (_, row) => [
    rows.kind[row],
    tape.pointer(rows.entry[row]!),
    rows.depth[row],
    rows.parent[row],
    rows.detail[row],
    rows.shape[row]?.schema ?? null
  ])
}

const ISSUES = new Map([
  ['/minecraft:entity/components/minecraft:scale', [{ message: 'A', severity: 'error' as const }]],
  [
    '/minecraft:entity/components/minecraft:scale/value',
    [{ message: 'B', severity: 'error' as const }]
  ],
  ['/minecraft:entity/description', [{ message: 'C', severity: 'error' as const }]]
])

const PART = {
  root: '/minecraft:entity/components/minecraft:type_family',
  outermost: '/minecraft:entity'
}

describe('any order of edits', () => {
  const pair = { types: ['array' as const], constraints: { min_items: 2, max_items: 2 } }
  const inner = schema({ value: pair, max: { required: true }, a: pair, key_1: { required: true } })
  const outer = schema({ family: pair, key_2: { required: true }, key_3: {} })
  const kinds = [inner, outer, null]

  it.each([
    ['as it is', 7, false, {}],
    ['with schemas and problems', 11, true, {}],
    ['from a part that widens', 13, false, PART],
    ['from a part that widens, with schemas and problems', 17, true, PART]
  ])('shows the same as a form that has just been opened, %s', (_, seed, hasSchemas, options) => {
    const { form: view, document } = form(SOURCE, options)
    const next = random(seed)
    for (let step = 0; step < 1500; step++) {
      const at = view.rows.count ? next(view.rows.count) : 0
      view.activate(at)
      const entry = view.rows.count ? view.rows.entry[at]! : 0
      const isGroup = view.tape.kind(entry) <= 2
      if (hasSchemas) {
        if (!next(40)) view.setShowsAll(!view.showsAll)
        if (!next(3)) {
          const ids = view.wanted(0, 200)
          const models = ids.map(id => kinds[id % 3]!)
          view.setModels(ids, models, document.version)
        }
        view.setIssues(ISSUES)
      }
      switch (next(12)) {
        case 0:
          if (view.rows.count > 12) view.remove()
          break
        case 1:
          view.duplicate()
          break
        case 2:
          view.move(next(2) ? 1 : -1)
          break
        case 3:
          view.setOpen(entry, !view.values.isOpen(entry))
          break
        case 4:
          if (!isGroup) view.commit(at, next(100))
          break
        case 5:
          if (!isGroup) view.commit(at, next(2) ? { a: [1, { b: 2 }] } : ['x', 'y'])
          break
        case 6:
          undo(document)
          break
        case 7:
          redo(document)
          break
        case 8:
          view.values.setSelected(entry, !!next(2))
          break
        case 9:
          view.rename(entry, `key_${next(20)}`)
          break
        case 10:
          view.setQuery(['', '', 'a', '1'][next(4)]!)
          break
        case 11:
          if (!isGroup)
            view.commit(
              at,
              [
                [1, 2],
                [true, 2],
                [1, 2, 3]
              ][next(3)]
            )
      }
      if ('outermost' in options && (step === 500 || step === 1000)) {
        view.setQuery('')
        expect(view.widen()).toBe(true)
      }
      const { active } = view
      const changed = columns(view)
      view.relist()
      expect(changed).toEqual(columns(view))
      expect(view.active).toBe(active)
      if (!hasSchemas) {
        const { root } = view
        const fresh = new FormDocument(new EditorDocument(document.text), {
          ...options,
          root: root === NONE ? '/nothing' : view.tape.pointer(root),
          open: view.openPointers()
        })
        // A form that starts somewhere has that open.
        if (root !== NONE && !view.values.isOpen(root)) fresh.setOpen(fresh.root, false)
        fresh.setQuery(view.query)
        expect(lines(view)).toEqual(lines(fresh))
        fresh.dispose()
      }
      if (view.active !== NONE) expect(view.active).toBeLessThan(view.rows.count)
      let selected = 0
      for (let at = 0; at < view.tape.count; at++) {
        const id = view.values.tags.of(at)
        if (id === NONE) continue
        expect(view.values.entries[id]).toBe(at)
        if (view.values.isMarked(at)) selected++
      }
      expect(view.values.selectedCount).toBe(selected)
    }
  })
})

describe('a second look', () => {
  const read = (document: EditorDocument) => JSON.parse(document.text.toString())
  const select = (form: FormDocument, ...pointers: string[]) => {
    for (const pointer of pointers) form.values.setSelected(form.tape.find(pointer), true)
  }

  it('edits a value although the group around it is selected too', () => {
    const { document, form: it } = form({ g: { a: 1, b: 2, o: {} }, c: 3, p: {} })
    select(it, '/g', '/g/a', '/g/b', '/c')
    it.commit(row(it, '/g/a'), 9)
    expect(read(document)).toEqual({ g: { a: 9, b: 9, o: {} }, c: 9, p: {} })
    it.values.clearSelection()
    select(it, '/g', '/g/o', '/p')
    it.commit(row(it, '/g/o'), '')
    expect(read(document)).toEqual({ g: { a: 9, b: 9, o: '' }, c: 9, p: '' })
  })

  it('edits hidden numbers but skips other literals and read-only selections in one undo step', () => {
    const original = { count: 1, enabled: true, optional: null, fixed: 4, hidden: { count: 2 } }
    const { document, form: view } = form(original)
    setModel(view, '', schema({ fixed: { readOnly: true } }))
    view.setOpen(view.tape.find('/hidden'), false)
    select(view, '/count', '/enabled', '/optional', '/fixed', '/hidden/count')
    const group = Symbol()
    view.commit(row(view, '/count'), 5, group)
    view.commit(row(view, '/count'), 6, group)
    expect(read(document)).toEqual({ ...original, count: 6, hidden: { count: 6 } })
    undo(document)
    expect(read(document)).toEqual(original)
  })

  it('skips nested, mixed and read-only lists with the same tape length as a vector', () => {
    const original = { a: [1, 2, 3], nested: [4, [5]], mixed: [1, false, 3], fixed: [4, 5, 6] }
    const { document, form: view } = form(original)
    setModel(view, '', schema({ fixed: { readOnly: true } }))
    select(view, '/a', '/nested', '/mixed', '/fixed')
    view.commitPart(row(view, '/a'), 0, 9)
    expect(read(document)).toEqual({ ...original, a: [9, 2, 3] })
  })

  it('rejects a component edit after the starting vector changed shape', () => {
    const { form: view } = form({ a: [1, [2]] })
    expect(view.commitPart(row(view, '/a'), 1, 9)).toBe(false)
  })

  it('blocks additions and paste into read-only lists', () => {
    const { form: view } = form({ fixed: [] })
    setModel(view, '', schema({ fixed: { readOnly: true } }))
    activate(view, '/fixed')
    expect(view.addMember(view.tape.find('/fixed'), null, 1)).toBe(false)
    expect(view.paste('[1]')).toBe(false)
  })

  it('checks the entire paste against remaining capacity', () => {
    const { document, form: view } = form({ a: [1, 2] })
    setModel(view, '', schema({ a: { constraints: { max_items: 3 } } }))
    activate(view, '/a')
    expect(view.paste('[3,4]')).toBe(false)
    expect(view.paste('[[3,4]]')).toBe(true)
    expect(read(document)).toEqual({ a: [1, 2, [3, 4]] })
  })

  it('admits a duplicate selection atomically by destination', () => {
    const original = { a: [1, 2], b: [3, 4] }
    const { document, form: view } = form(original)
    const list = { constraints: { max_items: 3 } }
    setModel(view, '', schema({ a: list, b: list }))
    select(view, '/a/0', '/b/0', '/b/1')
    expect(view.duplicate()).toBe(false)
    expect(read(document)).toEqual(original)
    view.values.setSelected(view.tape.find('/b/1'), false)
    expect(view.duplicate()).toBe(true)
    expect(read(document)).toEqual({ a: [1, 1, 2], b: [3, 3, 4] })
    undo(document)
    expect(read(document)).toEqual(original)
  })

  it('writes a part only into lists of the same kind', () => {
    const { document, form: it } = form({ a: [1, 2, 3], b: [4, 5, 6], c: ['x', 'y', 'z'] })
    select(it, '/a', '/b', '/c')
    it.commitPart(row(it, '/a'), 0, 9)
    expect(read(document)).toEqual({ a: [9, 2, 3], b: [9, 5, 6], c: ['x', 'y', 'z'] })
  })

  it('stays with its root', () => {
    const { document, form: it } = form({ l: [{ a: 1 }, { a: 2 }] }, { root: '/l/1' })
    const at = document.text.toString().indexOf('{', 1)
    document.edit({ changes: [{ from: at, to: at, insert: document.text.create('{"a":0},') }] })
    it.commit(0, 99)
    expect(read(document)).toEqual({ l: [{ a: 0 }, { a: 1 }, { a: 99 }] })
    const whole = new FormDocument(document)
    whole.remove([whole.tape.find('/l/2')])
    whole.edit({ kind: 'append', pointer: '/l', value: { a: 5 } })
    expect(it.rows.count).toBe(0)
  })

  it('selects alike only inside of its root', () => {
    const groups = { g1: { hp: { value: 1 } }, g2: { hp: { value: 2 } } }
    const { document, form: it } = form(groups, { root: '/g1' })
    const entry = it.tape.find('/g1/hp/value')
    it.reveal(entry)
    it.selectAlike(entry)
    it.commit(row(it, '/g1/hp/value'), 9)
    expect(read(document)).toEqual({ g1: { hp: { value: 9 } }, g2: { hp: { value: 2 } } })
  })

  it('comes back to its page, and keeps the search when it becomes a tree', () => {
    const { form: it } = form({ g: { a: { b: 5 } } }, { page: '/g/a', open: [] })
    it.setPaged(true)
    expect(it.pagePointer).toBe('/g/a')
    it.setQuery('5')
    it.setPaged(false)
    expect(it.query).toBe('5')
    it.setPaged(true)
    it.setQuery('')
    it.setPaged(false)
    expect(lines(it)).toEqual(['G', ' A', '  B'])
  })

  it('fixes the value that has the problem, wherever it went', () => {
    const { document, form: it } = form({ list: ['bad', 'worse', 'good', 'other'] })
    const issue = (pointer: string): [string, FormIssue[]] => {
      const fixes = [{ title: 'Remove', edit: { kind: 'remove' as const, pointer } }]
      return [pointer, [{ message: pointer, severity: 'error', fixes }]]
    }
    it.setIssues(new Map([issue('/list/0'), issue('/list/1')]))
    it.moveTo(it.tape.find('/list/0'), 2)
    expect(it.problems.map(({ issue }) => issue.message)).toEqual(['/list/1', '/list/0'])
    const [problem] = it.problemsOf(row(it, '/list/2'))
    it.fix(it.problems[problem!]!, it.fixesOf(problem!)[0]!)
    expect(read(document).list).toEqual(['worse', 'good', 'other'])
    expect(it.problems).toHaveLength(1)
  })

  it('pastes a simple value into a missing setting', () => {
    const { document, form: it } = form({})
    setModel(it, '', schema({ name: { types: ['string'], required: true } }))
    it.activate(0)
    expect(it.paste('Cow')).toBe(true)
    expect(read(document)).toEqual({ name: 'Cow' })
  })
})

describe('replacing literal text in authored strings', () => {
  const all = (matches: StringMatches) =>
    Array.from({ length: matches.count }, (_, index) => matches.at(index)!)

  it('finds hidden values and edits only their tokens in one undo step', () => {
    const source = String.raw`{
  // Bee
  "Bee": 12, "a/b": { "~": ["B\u0065e\nBee", /* Bee */ "Bee", true, null] },
  "other": "\u0061", "Bees": "bee"
}`
    const { form: view, document } = form(source)
    view.setOpen(view.tape.find('/a~1b'), false)
    view.setQuery('other')
    const matches = new StringMatches(view, 'Bee')
    expect(matches.occurrences).toBe(3)
    expect(all(matches)).toEqual([
      { pointer: '/a~1b/~0/0', value: 'Bee\nBee' },
      { pointer: '/a~1b/~0/1', value: 'Bee' }
    ])
    expect(document.text.toString()).toBe(source)
    expect(matches.replace('$&"')).toBe(true)
    const edited = source
      .replace(String.raw`"B\u0065e\nBee"`, () => String.raw`"$&\"\n$&\""`)
      .replace(`"Bee", true`, () => String.raw`"$&\"", true`)
    expect(document.text.toString()).toBe(edited)
    undo(document)
    expect(document.text.toString()).toBe(source)
    redo(document)
    expect(document.text.toString()).toBe(edited)
  })

  it('can change just one repeated value and refuses once the file has changed', () => {
    const { form: view, document } = form(['a\nb', 'a\nb'])
    const matches = new StringMatches(view, 'a\n')
    expect(matches.replace('', 1)).toBe(true)
    expect(JSON.parse(document.text.toString())).toEqual(['a\nb', 'b'])
    expect(matches.isStale).toBe(true)
    expect(matches.at(0)).toBeUndefined()
    expect(matches.replace('')).toBe(false)
  })

  it('does nothing for empty, absent or unchanged matches, broken files and readonly forms', () => {
    const { form: view } = form({ Bee: 2, name: 'bee' })
    for (const find of ['', 'Bee', '2', '": "', '"', '{']) {
      const matches = new StringMatches(view, find)
      expect(matches.count).toBe(0)
      expect(matches.replace('Fox')).toBe(false)
    }
    const matches = new StringMatches(view, 'bee')
    expect(matches.replace('bee')).toBe(false)
    view.isReadonly = true
    expect(matches.replace('Fox')).toBe(false)
    expect(new StringMatches(view, 'bee').count).toBe(0)
    expect(new StringMatches(form('["bee",').form, 'bee').replace('Fox')).toBe(false)
  })

  it('finds what reading every string finds, across the pieces of an edited text', () => {
    const words = ['ab', 'a"b', 'a\\b', 'aab', '\n', 'é', '😀', 'b', '']
    let seed = 7
    const next = (count: number) => (seed = (seed * 16_807) % 2_147_483_647) % count
    const word = () => Array.from({ length: next(5) }, () => words[next(words.length)]).join('')
    const { form: view, document } = form(Array.from({ length: 300 }, word))
    for (let edit = 0; edit < 200; edit++) {
      const at = view.tape.start(1 + next(300)) + 1
      document.edit({ changes: [{ from: at, to: at, insert: document.text.create('ab') }] })
    }
    for (const find of [...words.slice(0, -1), 'aba', 'bab', 'b"a', 'ab'.repeat(20)]) {
      const strings = view.tape.value(0) as string[]
      const found = strings.flatMap((value, index) =>
        value.includes(find) ? [{ pointer: `/${index}`, value }] : []
      )
      const matches = new StringMatches(view, find)
      expect(all(matches)).toEqual(found)
      expect(matches.occurrences).toBe(
        found.reduce((sum, { value }) => sum + value.split(find).length - 1, 0)
      )
      const before = document.text.toString()
      for (const replacement of ['', 'x"\\\n', find + find]) {
        expect(new StringMatches(view, find).replace(replacement)).toBe(found.length > 0)
        if (!found.length) continue
        const expected = strings.map(value => value.replaceAll(find, () => replacement))
        expect(JSON.parse(document.text.toString())).toEqual(expected)
        expect(view.tape.value(0)).toEqual(expected)
        undo(document)
        expect(document.text.toString()).toBe(before)
      }
    }
  })

  it('makes one change for a value where the text and escapes cross the pieces of a file', () => {
    // A new text comes in pieces of this size.
    const size = 32_768
    for (const inner of ['abababa', String.raw`ab\u0061bab`, String.raw`abab\n`, 'éab😀ab'])
      for (let shift = 0; shift <= inner.length; shift++) {
        const source = `["${'-'.repeat(size - shift - 2)}${inner}", /* ab */ "ab", {"ab": "ba"}]`
        const { form: view, document } = form(source)
        const values = view.tape.value(0) as [string, string, object]
        const matches = new StringMatches(view, 'ab')
        expect(matches.count).toBe(2)
        expect(matches.occurrences).toBe(values[0].split('ab').length)
        let count = 0
        document.subscribe(({ changes }) => (count = changes.length))
        expect(matches.replace('é"')).toBe(true)
        expect(count).toBe(2)
        expect(view.tape.value(0)).toEqual([values[0].replaceAll('ab', 'é"'), 'é"', { ab: 'ba' }])
        expect(document.text.toString()).toContain('/* ab */')
        undo(document)
        expect(document.text.toString()).toBe(source)
      }
  })
})

it('finds literal punctuation across split text pieces after an edit', () => {
  const { document, form: view } = form({
    first: 'a'.repeat(50000) + 'b'.repeat(50000),
    other: 'axb'
  })
  const at = view.tape.start(1) + 50001
  document.edit({ changes: [{ from: at, to: at, insert: document.text.create('.') }] })
  view.setQuery('A.B')
  expect(lines(view)).toEqual(['First'])
  undo(document)
  expect(lines(view)).toEqual([])
})

it('updates issue text in place and keeps missing and escaped paths attached to their owner', () => {
  const { form: view } = form({ 'a/b': { '~': 1 }, c: { d: 1 } })
  const update = (message: string) =>
    view.setIssues(
      new Map([
        ['/a~1b/~0/missing', [{ message, severity: 'error' as const }]],
        ['/c/d', [{ message: 'second', severity: 'error' as const }]]
      ])
    )
  update('first')
  update('changed')
  expect(view.problemEntry(0)).toBe(view.tape.find('/a~1b/~0'))
  expect(
    lines(view)
      .map(line => line.trim())
      .filter(line => line.includes('!'))
  ).toEqual(['~ ! changed', 'D ! second'])
  view.setOpen(view.tape.find('/a~1b'), false)
  expect(
    lines(view)
      .map(line => line.trim())
      .filter(line => line.includes('!'))
  ).toEqual(['D ! second'])
})

it('lists numbers in one row again although something is wrong with them', () => {
  const { document, form: view } = form('{"a":[1,2,true],"b":0}', { open: ['', '/a'] })
  setModel(view, '', schema({ a: { constraints: { min_items: 3, max_items: 3 } } }))
  view.setIssues(new Map([['/a', [{ message: 'odd', severity: 'error' as const }]]]))
  const write = (from: string, to: string) => {
    const at = document.text.toString().indexOf(from)
    document.edit({
      changes: [{ from: at, to: at + from.length, insert: document.text.create(to) }]
    })
    const shown = lines(view)
    view.relist()
    expect(shown).toEqual(lines(view))
    return shown.length
  }
  expect(lines(view)).toHaveLength(5)
  expect(write('true', '3')).toBe(2)
  expect(write('3', 'true')).toBe(5)
})

describe('the comment with the statements for a build', () => {
  const BODY = '{\n  "a": 1,\n  // why\n  "b": 2\n}'
  const FIELDS = ['A', '// why', 'B']
  const commented = (head: string) => form(head + BODY, { comments: true })
  const shown = (view: FormDocument) =>
    lines(view).map((label, row) => (label.trim() === 'Comment' ? view.commentLine(row) : label))

  it.each([
    ['only statements', '/* @extend(./a.json) @omit */\n', []],
    ['only statements on several lines', '/**\n * @extend(./a.json)\n * @omit\n */\n', []],
    ['notes and statements', '/**\n * Mine.\n * @omit\n */\n', ['/**', '* Mine.', '*/']],
    ['only notes', '/**\n * Mine.\n * Yours.\n */\n', ['/**', '* Mine.', '* Yours.', '*/']],
    ['an ignore above', '/* salp-ignore a/b */\n/* @omit */\n', ['/* salp-ignore a/b */']],
    // A build only reads the first one.
    ['another one below', '/* Mine. */\n/* @omit */\n', ['/* Mine. */', '/* @omit */']]
  ])('shows what else is in it: %s', (_, head, rows) => {
    expect(shown(commented(head).form)).toEqual([...rows, ...FIELDS])
  })

  it('follows edits of it, and undo', () => {
    const { form: view, document } = commented('/* @omit */\n')
    const insert = (from: number, text: string) =>
      document.edit({ changes: [{ from, to: from, insert: document.text.create(text) }] })
    insert(3, 'Mine. ')
    expect(shown(view)).toEqual(['/* Mine. */', ...FIELDS])
    view.activate(0)
    undo(document)
    expect(shown(view)).toEqual(FIELDS)
    expect(view.active).not.toBe(0)
    insert(0, '// first\n')
    expect(shown(view)).toEqual(['// first', '/* @omit */', ...FIELDS])
  })

  it.each(['/* @omit */\n', '/**\n * Mine.\n * @omit\n */\n'])(
    'stays in the file while the settings below %j change',
    head => {
      const { form: view, document } = commented(head)
      const before = shown(view)
      const { length } = before
      activate(view, '/a')
      expect(view.duplicate()).toBe(true)
      expect(document.text.toString().startsWith(head)).toBe(true)
      expect(view.rows.count).toBe(length + 1)
      undo(document)
      activate(view, '/a')
      expect(view.move(1)).toBe(true)
      expect(document.text.toString().startsWith(head)).toBe(true)
      undo(document)
      activate(view, '/a')
      expect(view.remove()).toBe(true)
      expect(document.text.toString().startsWith(head)).toBe(true)
      undo(document)
      expect(document.text.toString()).toBe(head + BODY)
      expect(shown(view)).toEqual(before)
      // The place of a comment further down is still its own.
      const why = before.indexOf('// why')
      view.activate(why)
      view.edit({ kind: 'set', pointer: '/a', value: [1, 2, 3] } as never)
      expect(view.commentLine(view.active)).toBe('// why')
    }
  )
})

it('removes overlapping targets in any order as one undo step', () => {
  const source = '{"a":{"x":1},"b":2,"c":3,"d":4}'
  const { form: view, document } = form(source)
  const entries = ['/d', '/a/x', '/a', '/d'].map(path => view.tape.find(path))
  expect(view.remove(entries)).toBe(true)
  expect(document.text.toString()).toBe('{"b":2,"c":3}')
  undo(document)
  expect(document.text.toString()).toBe(source)
})
