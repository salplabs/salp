import { describe, expect, it } from 'vite-plus/test'
import { emptyFormSchema, type FormSchema } from './formSchema'
import {
  buildFormRows,
  createFormRow,
  FormRowBuilder,
  formReadablePreview,
  formValuePreview,
  formWidgetFor
} from './formRows'
import { formIssuesFromLsp } from './formValidation'
import { humanizeKey, starterValue } from './formValues'

const object = (
  properties: Record<string, FormSchema>,
  required: string[] = [],
  overrides: Partial<FormSchema> = {}
) =>
  emptyFormSchema({
    types: ['object'],
    properties: Object.entries(properties).map(([name, schema]) => ({
      name,
      required: required.includes(name),
      schema
    })),
    ...overrides
  })
const number = (constraints: FormSchema['constraints'] = {}) =>
  emptyFormSchema({ types: ['number'], constraints })

const entitySchema = object(
  {
    format_version: emptyFormSchema({ types: ['string'], examples: ['1.21.0'] }),
    scale: number({ minimum: 0, maximum: 10 }),
    collision: object({ width: number(), height: number() }),
    tags: emptyFormSchema({ types: ['array'], items: emptyFormSchema({ types: ['string'] }) }),
    pivot: emptyFormSchema({
      types: ['array'],
      items: number(),
      constraints: { minItems: 3, maxItems: 3 }
    }),
    events: object({}, [], {
      dynamic: {
        schema: emptyFormSchema({ types: ['object'] }),
        keyPatterns: [],
        namePatterns: [],
        keyPatternRequired: false,
        keySuggestions: []
      }
    })
  },
  ['format_version']
)

function summarize(rows: ReturnType<typeof buildFormRows>) {
  return rows.map(
    row =>
      `${'  '.repeat(row.depth)}${row.kind}:${row.key || row.label}${row.kind === 'field' ? `=${row.widget}${row.present ? '' : '?'}` : ''}`
  )
}

describe('form rows', () => {
  it('flattens present values, inline optional properties and add affordances', () => {
    const rows = buildFormRows({
      schema: entitySchema,
      value: {
        format_version: '1.21.0',
        collision: { width: 1 },
        tags: ['a'],
        pivot: [0, 1, 0],
        events: { 'demo:go': {} }
      }
    })
    // Source order for present properties, then optional ones offered inline.
    expect(summarize(rows)).toEqual([
      'field:format_version=choice',
      'field:collision=object',
      '  field:width=number',
      '  field:height=number?',
      'field:tags=array',
      '  field:0=text',
      '  add-item:Add item',
      'field:pivot=vector',
      'field:events=object',
      '  field:demo:go=object',
      '  add-property:Add property',
      'field:scale=slider?'
    ])
  })

  it('follows the source order of present properties and exposes it for reordering', () => {
    const rows = buildFormRows({
      schema: entitySchema,
      value: { tags: [], collision: {}, format_version: '1' },
      isExpanded: () => false
    })
    expect(
      rows.filter(row => row.present).map(row => [row.key, row.order, row.orderCount])
    ).toEqual([
      ['tags', 0, 3],
      ['collision', 1, 3],
      ['format_version', 2, 3]
    ])
    expect(
      buildFormRows({ schema: entitySchema, value: { format_version: '1' }, readonly: true })[0]!
        .order
    ).toBe(-1)
  })

  it('offers an inline reset only for scalars that differ from their default', () => {
    const schema = object({
      volume: emptyFormSchema({ types: ['number'], default: 1 }),
      group: object({}, [], { default: {} })
    })
    const rows = buildFormRows({ schema, value: { volume: 0.5, group: { a: 1 } } })
    expect(rows.find(row => row.key === 'volume')!.resettable).toBe(true)
    expect(rows.find(row => row.key === 'group')!.resettable).toBe(false)
    expect(
      buildFormRows({ schema, value: { volume: 1 } }).find(row => row.key === 'volume')!.resettable
    ).toBe(false)
  })

  it('flags missing required properties', () => {
    const rows = buildFormRows({ schema: entitySchema, value: {} })
    expect(rows.find(row => row.key === 'format_version')).toMatchObject({
      present: false,
      issues: [{ severity: 'error' }]
    })
  })

  it('exempts only the labeled root from missing required errors', () => {
    const input = {
      schema: object({ vibration: emptyFormSchema({ types: ['string'] }) }, ['vibration']),
      rootPointer: '/emit_vibration',
      rootLabel: 'Emit Vibration'
    }
    expect(buildFormRows({ ...input, value: undefined })[0]!.issues).toEqual([])
    const rows = buildFormRows({ ...input, value: {} })
    expect(rows.find(row => row.key === 'vibration')).toMatchObject({
      present: false,
      issues: [{ severity: 'error' }]
    })
  })

  it('refreshes help and quick fixes independently when the diagnostic message stays the same', () => {
    const builder = new FormRowBuilder()
    const schema = object({ a: number() })
    const value = { a: 0 }
    const build = (help: string, replacement: number) => {
      const { issues } = formIssuesFromLsp([
        {
          message: 'Too small',
          data: {
            pointer: '/a',
            help,
            fixes: [{ title: 'Increase', pointer: '/a', value: replacement }]
          }
        }
      ])
      return builder.build({ schema, value, diagnostics: issues })[0]!
    }
    const first = build('Check bounds', 1)
    expect(build('Check bounds', 1)).toBe(first)
    expect(build('Check bounds', 2).issues[0]!.fixes![0]!.edit).toEqual({
      kind: 'set',
      pointer: '/a',
      value: 2
    })
    expect(build('Minimum is two', 2).issues[0]!.help).toBe('Minimum is two')
  })

  it('collapses optional properties into a menu when there are many', () => {
    const many = emptyFormSchema({
      types: ['object'],
      properties: Array.from({ length: 10 }, (_, index) => ({
        name: `p${index}`,
        required: false,
        schema: emptyFormSchema({ types: ['string'] })
      }))
    })
    const rows = buildFormRows({ schema: many, value: { p3: 'x' } })
    expect(rows.map(row => row.kind)).toEqual(['field', 'add-property'])
    expect(rows[1]!.candidates.map(candidate => candidate.name)).toHaveLength(9)
  })

  it('reuses unchanged rows by identity across builds', () => {
    const builder = new FormRowBuilder()
    const first = builder.build({
      schema: entitySchema,
      value: { format_version: '1', collision: { width: 1, height: 2 } }
    })
    const second = builder.build({
      schema: entitySchema,
      value: { format_version: '1', collision: { width: 5, height: 2 } }
    })
    const byKey = (rows: typeof first, key: string) => rows.find(row => row.key === key)!
    expect(byKey(second, 'format_version')).toBe(byKey(first, 'format_version'))
    // A container's row only renders its summary, so a changed child keeps it.
    expect(byKey(second, 'collision')).toBe(byKey(first, 'collision'))
    expect(byKey(second, 'height')).toBe(byKey(first, 'height'))
    expect(byKey(second, 'width')).not.toBe(byKey(first, 'width'))
  })

  it('re-creates only the edited row in a large document', () => {
    const value = Object.fromEntries(
      Array.from({ length: 2_000 }, (_, index) => [
        `entry_${index}`,
        { name: `n${index}`, scale: index, enabled: true }
      ])
    )
    const schema = emptyFormSchema()
    const builder = new FormRowBuilder()
    const first = builder.build({ schema, value, isExpanded: () => true })
    const edited = { ...value, entry_1500: { ...value.entry_1500!, scale: -1 } }
    const second = builder.build({ schema, value: edited, isExpanded: () => true })
    expect(second).toHaveLength(first.length)
    const changed = second.filter((row, index) => row !== first[index])
    expect(changed.map(row => row.pointer)).toEqual(['/entry_1500/scale'])
  })

  describe('subtree reuse', () => {
    const entries = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `entry_${index}`,
          { name: `n${index}`, inner: { deep: { value: index } }, tags: ['a', 'b'] }
        ])
      )
    const schema = emptyFormSchema()

    it('splices untouched containers and matches a fresh build', () => {
      const value = entries(50)
      const builder = new FormRowBuilder()
      const input = (next: unknown) => ({
        schema,
        value: next,
        revision: [1],
        isExpanded: () => true
      })
      const first = builder.build(input(value))
      const edited = {
        ...value,
        entry_7: { ...value.entry_7, inner: { deep: { value: -1 } } }
      }
      const second = builder.build(input(edited))
      const fresh = buildFormRows({ schema, value: edited, isExpanded: () => true })
      // Container rows keep their previous value by design; they render a summary.
      const shape = (rows: typeof fresh) =>
        rows.map(row => [row.id, row.expandable ? null : row.value, row.label, row.summary])
      expect(shape(second)).toEqual(shape(fresh))
      const changed = second.filter((row, index) => row !== first[index])
      expect(changed.map(row => row.pointer)).toEqual(['/entry_7/inner/deep/value'])
    })

    it('rebuilds when the revision changes', () => {
      const value = entries(3)
      const builder = new FormRowBuilder()
      let open = true
      const build = (revision: unknown[]) =>
        builder.build({ schema, value, revision, isExpanded: () => open })
      const expanded = build([1])
      expect(expanded.length).toBeGreaterThan(4)
      open = false
      // Same revision: the caller promised nothing changed.
      expect(build([1])).toHaveLength(expanded.length)
      expect(build([2])).toHaveLength(4)
    })

    it('does not reuse rows across filtered or unrevised builds', () => {
      const value = entries(3)
      const builder = new FormRowBuilder()
      builder.build({ schema, value, revision: [1], isExpanded: () => true })
      const filtered = builder.build({
        schema,
        value,
        revision: [1],
        filter: 'n2',
        isExpanded: () => true
      })
      expect(filtered.some(row => row.key === 'name' && row.value === 'n2')).toBe(true)
      const open = builder.build({ schema, value, isExpanded: () => true })
      expect(open).toHaveLength(buildFormRows({ schema, value, isExpanded: () => true }).length)
    })

    it('refreshes nested issues when diagnostics change', () => {
      const value = entries(3)
      const builder = new FormRowBuilder()
      const build = (diagnostics: Map<string, { message: string; severity: 'error' }[]>) =>
        builder.build({
          schema,
          value,
          diagnostics,
          revision: [1],
          isExpanded: () => false
        })
      const clean = build(new Map())
      const withIssue = build(
        new Map([['/entry_1/inner/deep', [{ message: 'bad', severity: 'error' as const }]]])
      )
      const row = (rows: typeof clean, pointer: string) =>
        rows.find(entry => entry.pointer === pointer)!
      expect(row(clean, '/entry_1').nestedIssues).toBe(0)
      expect(row(withIssue, '/entry_1').nestedIssues).toBe(1)
      expect(row(withIssue, '/entry_0').nestedIssues).toBe(0)
      expect(build(new Map()).find(entry => entry.pointer === '/entry_1')!.nestedIssues).toBe(0)
    })
  })

  it('humanizes keys', () => {
    expect(humanizeKey('minecraft:collision_box')).toBe('Collision box')
    expect(humanizeKey('maxHealth')).toBe('Max Health')
    expect(humanizeKey('a-b.c')).toBe('A b c')
    expect(humanizeKey('ns:')).toBe('ns:')
  })

  it('honours expansion, lazy schemas and loading state', () => {
    const lazy = emptyFormSchema({
      types: ['object'],
      properties: [
        {
          name: 'inner',
          required: false,
          schema: emptyFormSchema({ types: ['object'], partial: true })
        }
      ]
    })
    const loaded = emptyFormSchema({
      types: ['object'],
      properties: [
        { name: 'flag', required: true, schema: emptyFormSchema({ types: ['boolean'] }) }
      ]
    })
    const collapsed = buildFormRows({ schema: lazy, value: { inner: {} }, isExpanded: () => false })
    expect(summarize(collapsed)).toEqual(['field:inner=object'])
    const rows = buildFormRows({
      schema: lazy,
      value: { inner: { flag: true } },
      resolveSchema: (pointer, schema) => (pointer === '/inner' ? loaded : schema),
      isLoading: pointer => pointer === '/inner'
    })
    expect(summarize(rows)).toEqual(['field:inner=object', '  field:flag=toggle'])
    expect(rows[0]!.loading).toBe(true)
    // An unresolved group shows one placeholder rather than partial members.
    const pending = buildFormRows({
      schema: lazy,
      value: { inner: { flag: true } },
      isLoading: pointer => pointer === '/inner'
    })
    expect(pending.map(row => [row.kind, row.loading])).toEqual([
      ['field', true],
      ['note', true]
    ])
  })

  it('filters rows to matches, their ancestors and matching containers', () => {
    const rows = buildFormRows({
      schema: entitySchema,
      value: { format_version: '1', collision: { width: 1, height: 2 } },
      filter: 'heig'
    })
    expect(summarize(rows)).toEqual(['field:collision=object', '  field:height=number'])
  })

  it('merges external diagnostics and counts problems in collapsed containers', () => {
    const diagnostics = new Map([
      ['/collision/width', [{ message: 'Too wide', severity: 'error' as const }]]
    ])
    const rows = buildFormRows({
      schema: entitySchema,
      value: { format_version: '1', collision: { width: 1 } },
      diagnostics,
      isExpanded: () => false
    })
    expect(rows.find(row => row.key === 'collision')!.nestedIssues).toBe(1)
    const expanded = buildFormRows({
      schema: entitySchema,
      value: { format_version: '1', collision: { width: 1 } },
      diagnostics
    })
    expect(expanded.find(row => row.key === 'width')!.issues).toEqual([
      { message: 'Too wide', severity: 'error' }
    ])
  })

  it('edits schema-less documents through inferred, renamable entries', () => {
    const rows = buildFormRows({
      schema: emptyFormSchema(),
      value: { name: 'x', nested: { on: true } }
    })
    expect(summarize(rows)).toEqual([
      'field:name=text',
      'field:nested=object',
      '  field:on=toggle',
      '  add-property:Add property',
      'add-property:Add property'
    ])
    expect(rows[0]!.renamable).toBe(true)
  })

  it('renders a scalar root as its own row', () => {
    const schema = emptyFormSchema({
      types: ['string', 'object'],
      properties: [
        { name: 'event', required: false, schema: emptyFormSchema({ types: ['string'] }) }
      ]
    })
    const rows = buildFormRows({
      schema,
      value: 'demo:go',
      rootPointer: '/events/go/trigger',
      rootLabel: 'trigger'
    })
    expect(summarize(rows)).toEqual(['field:trigger=text'])
    expect(rows[0]).toMatchObject({
      pointer: '/events/go/trigger',
      removable: false,
      types: ['string', 'object']
    })
  })
})

describe('container previews', () => {
  it('summarizes collapsed containers on one line', () => {
    expect(formValuePreview({ value: 20, max: 40, name: 'bee' })).toBe(
      '{ value: 20, max: 40, name: "bee" }'
    )
    expect(formValuePreview([1, [2], { a: 1 }])).toBe('[1, […1], {…}]')
    expect(
      formValuePreview(
        Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`key${i}`, i]))
      ).endsWith('…')
    ).toBe(true)
    const rows = buildFormRows({
      schema: entitySchema,
      value: { format_version: '1', collision: { width: 1 } },
      isExpanded: () => false
    })
    expect(rows.find(row => row.key === 'collision')!.preview).toBe('{ width: 1 }')
  })

  it('describes collapsed containers in words', () => {
    const schema = object({ max: emptyFormSchema({ types: ['number'], title: 'Maximum' }) })
    expect(formReadablePreview({ value: 20, max: 40, on_fire: true, add: {} }, schema)).toBe(
      'Value 20 · Maximum 40 · On fire on · Add'
    )
    expect(formReadablePreview(['mob', 'monster'])).toBe('mob, monster')
    expect(formReadablePreview([{ a: 1 }])).toBe('')
    const withProto = Object.assign(Object.create({ inherited: 'skip' }), { max: 5 })
    expect(formValuePreview(withProto)).toBe('{ max: 5 }')
    expect(formReadablePreview(withProto, schema)).toBe('Maximum 5')
    const rows = buildFormRows({
      schema: entitySchema,
      value: { format_version: '1', collision: { width: 1 } },
      isExpanded: () => false
    })
    expect(rows.find(row => row.key === 'collision')!.readablePreview).toBe('Width 1')
  })

  it('constructs rows with complete defaults and detects field changes on rebuild', () => {
    const row = createFormRow({
      id: 'field:/a',
      kind: 'field',
      pointer: '/a',
      schema: emptyFormSchema({ types: ['string'] }),
      label: 'A'
    })
    expect(row.label).toBe('A')
    expect(row.index).toBe(-1)
    expect(row.order).toBe(-1)
    expect(row.widget).toBe('text')

    const builder = new FormRowBuilder()
    const first = builder.build({
      schema: entitySchema,
      value: { format_version: '1', collision: { width: 1 } },
      isExpanded: () => false
    })
    const second = builder.build({
      schema: entitySchema,
      value: { format_version: '1', collision: { width: 2 } },
      isExpanded: () => false
    })
    expect(second.find(entry => entry.key === 'collision')).not.toBe(
      first.find(entry => entry.key === 'collision')
    )
    expect(second.find(entry => entry.key === 'collision')!.preview).toBe('{ width: 2 }')
  })
})

describe('form widgets and starters', () => {
  it('picks controls from schema keywords', () => {
    expect(formWidgetFor(number({ minimum: 0, maximum: 1 }), 0.5, 'number')).toBe('slider')
    expect(formWidgetFor(number({ minimum: 0 }), 1, 'number')).toBe('number')
    expect(
      formWidgetFor(
        emptyFormSchema({ types: ['string'], constraints: { format: 'color-hex' } }),
        '',
        'string'
      )
    ).toBe('color')
    expect(
      formWidgetFor(
        emptyFormSchema({
          types: ['array'],
          constraints: { minItems: 3, maxItems: 3 },
          items: number()
        }),
        [],
        'array'
      )
    ).toBe('vector')
    expect(formWidgetFor(emptyFormSchema({ types: ['string'] }), '#ff00aa', 'string')).toBe('color')
    expect(
      formWidgetFor(
        emptyFormSchema({
          types: ['string'],
          embeddedLanguages: [
            { language: 'molang', starts_with: [], not_starts_with: [], leading_slash: 'optional' }
          ]
        }),
        'q.x',
        'string'
      )
    ).toBe('code')
    // Variable-length numeric lists keep their add and remove controls.
    expect(
      formWidgetFor(
        emptyFormSchema({ types: ['array'], items: emptyFormSchema({ types: ['number'] }) }),
        [1, 2, 3],
        'array'
      )
    ).toBe('array')
    expect(
      formWidgetFor(
        emptyFormSchema({
          types: ['array'],
          items: emptyFormSchema({ types: ['number'] }),
          constraints: { minItems: 2, maxItems: 3 }
        }),
        [1, 2],
        'array'
      )
    ).toBe('array')
    expect(
      formWidgetFor(
        emptyFormSchema({ types: ['array'], items: emptyFormSchema({ types: ['number'] }) }),
        [1, 2, 3, 4, 5],
        'array'
      )
    ).toBe('array')
    expect(formWidgetFor(emptyFormSchema(), [{}], null)).toBe('json')
  })

  it('starts new values from defaults, snippets, options and type', () => {
    expect(starterValue(emptyFormSchema({ types: ['number'], default: 3 }))).toBe(3)
    expect(starterValue(emptyFormSchema({ types: ['string'], default: null }))).toBe('')
    expect(starterValue(emptyFormSchema({ types: ['number'], constraints: { minimum: 1 } }))).toBe(
      1
    )
    expect(
      starterValue(
        emptyFormSchema({
          types: ['array'],
          items: emptyFormSchema({ types: ['number'] }),
          constraints: { minItems: 3 }
        })
      )
    ).toEqual([0, 0, 0])
    expect(
      starterValue(emptyFormSchema({ types: ['number', 'object'], default: 1 }), 'object')
    ).toEqual({})
    // Version lists start at the newest version.
    expect(
      starterValue(
        emptyFormSchema({
          types: ['string'],
          options: ['1.8.0', '1.21.50', '1.10.0'].map(value => ({ value }))
        })
      )
    ).toBe('1.21.50')
  })
})

it('creates required __proto__ fields as own JSON properties', () => {
  const schema = object({ ['__proto__']: emptyFormSchema({ types: ['string'] }) }, ['__proto__'])
  const starter = starterValue(schema)
  expect(JSON.stringify(starter)).toBe('{"__proto__":""}')
})
