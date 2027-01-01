import { Strings } from '@salplabs/columns'
import { EditorDocument } from '@salplabs/pegea/document'
import { describe, expect, it } from 'vite-plus/test'
import { FormDocument } from './formDocument'
import { emptyFormSchema, type FormSchema } from './formSchema'
import { Kinds } from './shapes'

const group = (properties: Record<string, Partial<FormSchema>>) =>
  emptyFormSchema({
    types: ['object'],
    properties: Object.entries(properties).map(([name, schema]) => ({
      name,
      required: false,
      schema: emptyFormSchema(schema)
    }))
  })

const open = (value: unknown) => {
  const form = new FormDocument(new EditorDocument(JSON.stringify(value)))
  form.setOpen(0, true, true)
  return form
}
const set = (form: FormDocument, models: Record<string, FormSchema | null>) => {
  const pointers = Object.keys(models)
  const handles = pointers.map(
    pointer => form.placeAt(form.rows.of(form.tape.find(pointer))).handle
  )
  form.setModels(handles, Object.values(models), form.document.version)
}
const at = (form: FormDocument, pointer: string) => form.values.shapeAt(form.tape.find(pointer))
const kinds = (form: FormDocument) => form.values['kinds'].count

describe('kinds of groups', () => {
  it('shares one shape between groups with the same schema, and forgets it with the last', () => {
    const form = open({ a: { x: 1 }, b: { x: 1 }, c: { x: 1 } })
    const [first, second] = [group({ x: {} }), group({ x: {}, y: {} })]
    set(form, { '/a': first, '/b': first, '/c': second })
    expect(at(form, '/a')).toBe(at(form, '/b'))
    expect(at(form, '/c')).not.toBe(at(form, '/a'))
    expect(kinds(form)).toBe(2)
    set(form, { '/c': first })
    expect(kinds(form)).toBe(1)
    form.remove([form.tape.find('/a')])
    expect(kinds(form)).toBe(1)
    set(form, { '/b': null, '/c': null })
    expect(kinds(form)).toBe(0)
    expect(at(form, '/b')).toBeNull()
  })

  it('releases hidden row shapes after partial and full relists', () => {
    const form = open({ a: { x: 1, y: 2 } })
    set(form, { '/a': group({ x: {}, y: {} }) })
    form.setOpen(form.tape.find('/a'), false)
    expect(form.rows.shape.slice(form.rows.count).some(Boolean)).toBe(false)
    form.setOpen(form.tape.find('/a'), true)
    form.setOpen(0, false)
    expect(form.rows.shape.slice(form.rows.count).some(Boolean)).toBe(false)
    expect(form['part'].shape.some(Boolean)).toBe(false)
  })

  it('does not list anything again for an answer that says the same', () => {
    const form = open({ a: { x: 1 }, list: [{ x: 1 }] })
    const schema = group({ x: {} })
    set(form, { '/a': schema, '/list': schema })
    const shape = at(form, '/a')
    let changes = 0
    form.subscribe(() => changes++)
    set(form, { '/a': schema, '/list': schema })
    expect(changes).toBe(0)
    expect(at(form, '/a')).toBe(shape)
  })

  it('keeps the numbers of names apart between documents that share a schema', () => {
    const schema = group({ x: { title: 'X' }, y: { title: 'Y' } })
    const [one, two] = [open({ a: { x: 1, y: 2 } }), open({ y: 0, a: { y: 2, x: 1 } })]
    for (const form of [one, two]) set(form, { '/a': schema })
    for (const form of [one, two])
      for (const name of ['x', 'y'])
        expect(form.values.schemaAt(form.tape.find(`/a/${name}`))).toBe(
          schema.properties.find(property => property.name === name)!.schema
        )
    expect(at(one, '/a')).not.toBe(at(two, '/a'))
  })
})

describe('items of lists', () => {
  const members = group({ speed: { title: 'Speed' } })
  const texts = (value: string) => ({
    types: ['array' as const],
    items: emptyFormSchema({ types: ['string', 'object'], options: [{ value }] })
  })

  it('have the members of the answer, and the rest of what is around the list', () => {
    const form = open({ a: { list: [{ speed: 1 }] }, b: { list: [{ speed: 1 }] } })
    const outer = group({ list: texts('walk') })
    set(form, { '/a': outer, '/b': outer, '/a/list': members, '/b/list': members })
    const items = form.values.schemaAt(form.tape.find('/a/list/0'))!
    expect(items.options).toEqual([{ value: 'walk' }])
    expect(items.properties).toBe(members.properties)
    expect(form.values.schemaAt(form.tape.find('/b/list/0'))).toBe(items)
    expect(form.values.schemaAt(form.tape.find('/a/list/0/speed'))).toBe(
      members.properties[0]!.schema
    )
    // One for both groups, and one for both lists.
    expect(kinds(form)).toBe(2)
  })

  it('follow a list that is declared in another way', () => {
    const form = open({ a: { list: [{ speed: 1 }] } })
    set(form, { '/a/list': members })
    const options = () => form.values.schemaAt(form.tape.find('/a/list/0'))!.options
    expect(options()).toEqual([])
    for (const value of ['walk', 'run', 'walk']) {
      set(form, { '/a': group({ list: texts(value) }) })
      expect(options()).toEqual([{ value }])
      expect(form.rows.shape[form.rows.of(form.tape.find('/a/list/0'))]!.schema.options).toEqual([
        { value }
      ])
      expect(kinds(form)).toBe(2)
    }
    set(form, { '/a': null })
    expect(options()).toEqual([])
    expect(kinds(form)).toBe(1)
  })

  it('do not become the members of what replaces the list', () => {
    const form = open({ a: [{ speed: 1 }] })
    set(form, { '/a': members })
    form.edit({ kind: 'set', pointer: '/a', value: { speed: 1 } })
    expect(form.values.schemaAt(form.tape.find('/a/speed'))).toBeNull()
  })
})

it('keeps its places when kinds go in any order', () => {
  const kinds = new Kinds(new Strings())
  const sources = Array.from({ length: 5 }, (_, index) => group({ [`m${index}`]: {} }))
  const taken = sources.map(source => kinds.take(source, false, null))
  for (const index of [1, 4, 0]) kinds.release(taken[index]!)
  expect(kinds.count).toBe(2)
  expect(kinds.take(sources[2]!, false, null)).toBe(taken[2])
  expect(kinds.take(sources[1]!, false, null)).not.toBe(taken[1])
  kinds.release(taken[2]!)
  kinds.release(taken[2]!)
  kinds.release(taken[3]!)
  expect(kinds.count).toBe(1)
})
