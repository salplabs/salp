// @vitest-environment jsdom
import { NONE } from '@salplabs/json-source/tape'
import { EditorDocument } from '@salplabs/pegea/document'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { FormDocument, type FormOptions } from '../formDocument'
import { emptyFormSchema, type FormSchema } from '../formSchema'
import { menuOf } from './commands'
import { FormView, type FormHost } from './formView'

const ENTITY = {
  name: 'Cow',
  health: 20,
  is_baby: false,
  size: [1, 2, 3],
  loot: { table: 'cow', count: 1 },
  tags: ['a', 'b', 'c']
}

let view: FormView
let document_: EditorDocument

function open(
  value: unknown = ENTITY,
  {
    host = {},
    shape,
    ...options
  }: FormOptions & { host?: FormHost; shape?: Record<string, Partial<FormSchema>> } = {}
) {
  document_ = new EditorDocument(JSON.stringify(value, null, 2))
  const form = new FormDocument(document_, options)
  if (shape) {
    const schema = emptyFormSchema({
      types: ['object'],
      properties: Object.entries(shape).map(([name, overrides]) => ({
        name,
        required: false,
        schema: emptyFormSchema(overrides)
      }))
    })
    const [id] = form.wanted(0, 0)
    form.setModels([id!], [schema], document_.version)
  }
  view = new FormView(form, host)
  document.body.append(view.element)
  view.flush()
  view.focus()
  return view
}

afterEach(() => {
  view.dispose()
  document.body.replaceChildren()
})

const value = () => JSON.parse(document_.text.toString())
const row = (name: string) => view.form.rows.of(view.form.tape.find(`/${name}`))
const line = (name: string) => {
  view.flush()
  return [...view.rowsElement.querySelectorAll<HTMLElement>('.form-row')].find(
    element => view.rowOf(element) === row(name)
  )!
}
const names = () => {
  view.flush()
  return [...view.rowsElement.querySelectorAll<HTMLElement>('.form-row')]
    .filter(element => view.rowOf(element) !== NONE)
    .sort((a, b) => view.rowOf(a) - view.rowOf(b))
    .map(element => element.firstElementChild!.textContent)
}
const press = (key: string, options: KeyboardEventInit = {}) =>
  document.activeElement!.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  )
/** What somebody else writes at the start of the file. */
const insert = (text: string) =>
  document_.edit({ changes: [{ from: 1, to: 1, insert: document_.text.create(text) }] })
const type = (text: string) => {
  const field = document.activeElement as HTMLTextAreaElement
  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
}
const click = (element: Element, options: MouseEventInit = {}) =>
  element.dispatchEvent(new MouseEvent('click', { bubbles: true, ...options }))
const pointer = (element: Element, kind: string, x: number, y: number, extra = {}) => {
  const event = new MouseEvent(kind, { bubbles: true, clientX: x, clientY: y, ...extra })
  Object.assign(event, { pointerId: 1, pointerType: 'mouse', ...extra })
  element.dispatchEvent(event)
}
const isTyping = () => document.activeElement?.className === 'form-field'

it('has an input for colors once somebody picks one, and uses it again', () => {
  open({ first: '#112233', second: '#80aabbcc' })
  const inputs = () => view.element.querySelectorAll<HTMLInputElement>('input[type=color]')
  expect(inputs()).toHaveLength(0)
  view.field.pickColor(row('first'))
  view.field.pickColor(row('second'))
  expect(inputs()).toHaveLength(1)
  const [input] = inputs()
  expect(input!.value).toBe('#aabbcc')
  input!.value = '#010203'
  input!.dispatchEvent(new Event('input'))
  // The opacity stays as it was.
  expect(value()).toEqual({ first: '#112233', second: '#80010203' })
})

it('reads numbers like the fields of the studios', () => {
  open({ count: 1 })
  view.go(0)
  press('Enter')
  type('1,000')
  press('Enter')
  expect(value()).toEqual({ count: 1000 })
})

describe('what is around a part', () => {
  const key = (key: string, options = {}) =>
    view.element.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
    )
  const group = { before: { x: 1 }, health: { value: 1, max: 2 }, after: { y: 1 } }
  const start = () => {
    open({ group }, { root: '/group/health', outermost: '' })
    view.go(0)
  }
  const at = () => view.form.tape.pointer(view.form.rows.entry[view.form.active]!)

  it('is where the left arrow key goes from the first row', () => {
    start()
    key('ArrowDown')
    expect(at()).toBe('/group/health/value')
    key('ArrowLeft')
    expect(at()).toBe('/group/health')
    expect(names()).toEqual(['Health', 'Value', 'Max'])
    key('ArrowLeft')
    expect(at()).toBe('/group')
    expect(names()).toEqual(['Group', 'Before', 'Health', 'Value', 'Max', 'After'])
    key('ArrowLeft')
    expect(at()).toBe('')
    // There is nothing around it, so the key closes it as usual.
    key('ArrowLeft')
    expect(names()).toHaveLength(1)
  })

  it('is where the up arrow key goes from the first row', () => {
    start()
    key('ArrowUp')
    expect(at()).toBe('/group/before')
    key('ArrowUp')
    expect(at()).toBe('/group')
    key('ArrowUp')
    expect(at()).toBe('')
    key('ArrowUp')
    expect(at()).toBe('')
  })

  it('takes something new from there', () => {
    start()
    key('ArrowLeft')
    key('Enter', { metaKey: true })
    const input = view.element.querySelector<HTMLInputElement>('.form-picker input')!
    input.value = 'extra'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(Object.keys(value().group)).toEqual(['before', 'health', 'after', 'extra'])
  })
})

describe('rows', () => {
  it('shows names and values', () => {
    open()
    expect(names()).toEqual([
      'Name',
      'Health',
      'Is baby',
      'Size',
      '1',
      '2',
      '3',
      'Loot',
      'Table',
      'Count',
      'Tags',
      '1',
      '2',
      '3'
    ])
    expect(line('name').textContent).toBe('NameCow')
    expect(line('is_baby').getAttribute('aria-checked')).toBe('false')
  })

  it('uses few elements for many rows, and the same ones while it scrolls', () => {
    open(Object.fromEntries(Array.from({ length: 20_000 }, (_, at) => [`key_${at}`, at])))
    const count = document.querySelectorAll('*').length
    expect(count).toBeLessThan(450)
    view.element.scrollTop = 300_000
    view.element.dispatchEvent(new Event('scroll'))
    expect(document.querySelectorAll('*').length).toBe(count)
    expect(names()).toContain('Key 10720')
  })

  it('keeps the groups around the first visible row in sight', () => {
    open({ list: Array.from({ length: 50 }, (_, at) => ({ at })) }, { open: ['/list', '/list/20'] })
    view.element.scrollTop = 28 * 21
    view.element.dispatchEvent(new Event('scroll'))
    const pins = [...view.element.querySelectorAll('.form-pins .form-row')]
    expect(pins.map(pin => pin.firstElementChild!.textContent)).toEqual(['List', '21'])
  })
})

describe('the keyboard', () => {
  it('moves, opens and closes', () => {
    open()
    press('ArrowDown')
    expect(view.form.active).toBe(0)
    press('End')
    press('ArrowLeft')
    expect(view.form.active).toBe(row('tags'))
    press('ArrowLeft')
    expect(names()).toHaveLength(11)
    press('ArrowRight')
    press('ArrowRight')
    expect(view.form.active).toBe(row('tags/0'))
  })

  it('replaces a value by typing, and goes on with Tab', () => {
    open()
    view.go(row('name'))
    press('S')
    expect(isTyping()).toBe(true)
    type('Sheep')
    press('Tab')
    expect(value().name).toBe('Sheep')
    type('16/2')
    press('Tab')
    expect(value().health).toBe(8)
    // The switch takes the space bar, and Tab goes on from there.
    press(' ')
    expect(value().is_baby).toBe(true)
    press('Tab')
    expect(isTyping()).toBe(true)
    press('Escape')
    expect(document.activeElement).toBe(view.element)
  })

  it('changes numbers in steps, which are one step for undo', () => {
    open()
    view.go(row('health'))
    press('Enter')
    press('ArrowUp')
    press('ArrowUp', { shiftKey: true })
    expect(value().health).toBe(31)
    press('Enter')
    view.form.undo()
    expect(value().health).toBe(20)
  })

  it('takes back what was tried out when somebody leaves with Escape', () => {
    open()
    view.go(row('health'))
    press('Enter')
    press('ArrowUp')
    press('Escape')
    expect(value().health).toBe(20)
  })

  it('takes back only its own steps, however long they took', () => {
    vi.useFakeTimers({ toFake: ['performance'] })
    open()
    view.go(row('health'))
    press('Enter')
    press('ArrowUp')
    vi.advanceTimersByTime(5000)
    press('ArrowUp')
    press('Escape')
    expect(value().health).toBe(20)
    view.form.commit(row('name'), 'Pig')
    view.go(row('health'))
    press('Enter')
    press('Escape')
    // At the end of what its range allows, a step changes nothing.
    expect(value().name).toBe('Pig')
    view.go(row('health'))
    press('Enter')
    press('ArrowUp')
    insert('"new": 1,')
    press('Escape')
    expect(value().new).toBe(1)
    vi.useRealTimers()
  })

  it('stays with its value, and leaves when that is gone', () => {
    open()
    view.go(row('health'))
    press('Enter')
    type('7')
    insert('"new": 1,')
    expect(isTyping()).toBe(true)
    view.form.remove([view.form.tape.find('/health')])
    expect(view.field.isOpen).toBe(false)
    press('Enter')
    expect(value()).toEqual({ new: 1, ...ENTITY, health: undefined })
  })

  it('writes nothing into a switch that Tab goes on from', () => {
    const gesture = vi.fn()
    open({ a: 1, b: true, c: 2 }, { host: { gesture } })
    view.go(row('a'))
    press('Enter')
    press('ArrowUp')
    press('Tab')
    expect(gesture.mock.calls).toEqual([['start'], ['end']])
    expect(view.form.active).toBe(row('b'))
    press('Tab')
    expect(value()).toEqual({ a: 2, b: true, c: 2 })
    expect(view.field.row).toBe(row('c'))
  })

  it('does not take a number that is none', () => {
    open()
    view.go(row('health'))
    press('Enter')
    type('many')
    press('Enter')
    expect(document.activeElement!.getAttribute('aria-invalid')).toBe('true')
    expect(value().health).toBe(20)
  })

  it('edits everything that is selected', () => {
    open()
    view.go(row('tags/0'))
    press('ArrowDown', { shiftKey: true })
    press('ArrowDown', { shiftKey: true })
    expect(view.form.values.selectedCount).toBe(3)
    press('x')
    type('x')
    press('Enter')
    expect(value().tags).toEqual(['x', 'x', 'x'])
  })

  it('renames, and refuses a name that exists', () => {
    open()
    view.go(row('health'))
    press('F2')
    type('name')
    press('Enter')
    expect(isTyping()).toBe(true)
    type('hearts')
    press('Enter')
    expect(Object.keys(value())[1]).toBe('hearts')
  })

  it('selects what is around the active row, and then what is around that', () => {
    open()
    view.go(row('loot/table'))
    press('a', { metaKey: true })
    expect(view.form.values.selectedCount).toBe(2)
    press('a', { metaKey: true })
    expect(view.form.values.selectedCount).toBe(6)
  })
})

describe('the pointer', () => {
  it('edits, flips and opens with one click', () => {
    open()
    click(line('name').children[1]!)
    expect(isTyping()).toBe(true)
    type('Pig')
    click(line('is_baby').children[1]!)
    document.activeElement!.dispatchEvent(new FocusEvent('blur'))
    expect(value()).toMatchObject({ name: 'Pig', is_baby: true })
    click(line('loot').children[0]!)
    expect(view.form.showsMembers(row('loot'))).toBe(false)
    expect(line('loot').textContent).toContain('Table cow')
  })

  it('still says what a row is about after its value has changed', () => {
    vi.useFakeTimers()
    try {
      open(ENTITY, { shape: { is_baby: { description: 'Whether it is small' } } })
      const title = () => line('is_baby').querySelector<HTMLElement>('.form-name')!.title
      pointer(line('is_baby'), 'pointerover', 0, 0)
      vi.advanceTimersByTime(200)
      expect(title()).toContain('Whether it is small')
      view.form.commit(row('is_baby'), true)
      view.flush()
      vi.advanceTimersByTime(200)
      expect(title()).toContain('Whether it is small')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does nothing on a row that is somewhere else by now', () => {
    const menu = vi.fn()
    open(ENTITY, { host: { menu } })
    const [health, table] = [line('health'), line('loot/table')]
    const menuOn = (element: Element) =>
      element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    document_.edit({ changes: [{ from: 1, to: 1, insert: document_.text.create('"new": {},') }] })
    menuOn(table)
    expect(menu).not.toHaveBeenCalled()
    menuOn(health)
    menuOn(line('health'))
    expect(menu).toHaveBeenCalled()
    expect(view.form.active).toBe(row('health'))
  })

  it('drags a number', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    open()
    const target = line('health').children[1]!
    pointer(target, 'pointerdown', 100, 10)
    pointer(target, 'pointermove', 120, 10)
    vi.advanceTimersToNextFrame()
    expect(value().health).toBe(25)
    pointer(target, 'pointermove', 140, 10)
    pointer(target, 'pointerup', 140, 10)
    click(target)
    expect(value().health).toBe(30)
    expect(isTyping()).toBe(false)
    view.form.undo()
    expect(value().health).toBe(20)
    vi.useRealTimers()
  })

  it('drags the same number after an edit from somewhere else, until it is gone', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })
    open()
    const target = line('health').children[1]!
    pointer(target, 'pointerdown', 100, 10)
    pointer(target, 'pointermove', 120, 10)
    vi.advanceTimersToNextFrame()
    insert('"new": 1,')
    vi.advanceTimersByTime(2000)
    pointer(target, 'pointermove', 140, 10)
    vi.advanceTimersToNextFrame()
    expect(value()).toMatchObject({ new: 1, name: 'Cow', health: 30 })
    view.form.remove([view.form.tape.find('/health')])
    const before = value()
    pointer(target, 'pointermove', 180, 10)
    vi.advanceTimersToNextFrame()
    pointer(target, 'pointerup', 180, 10)
    expect(value()).toEqual(before)
    vi.useRealTimers()
  })

  it('leaves the row that takes the place of a swiped one', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    open()
    const target = line('name').children[0]!
    const swipe = { pointerType: 'touch' }
    pointer(target, 'pointerdown', 300, 10, swipe)
    pointer(target, 'pointermove', 280, 10, swipe)
    view.form.remove([view.form.tape.find('/name')])
    pointer(target, 'pointermove', -300, 10, swipe)
    pointer(target, 'pointerup', -300, 10, swipe)
    expect(value().health).toBe(20)
    vi.useRealTimers()
  })

  it('drags an item to another place', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    open()
    const target = line('tags/0').children[0]!
    const y = row('tags/0') * 28 + 14
    pointer(target, 'pointerdown', 10, y)
    pointer(target, 'pointermove', 10, y + 60)
    pointer(target, 'pointerup', 10, y + 60)
    expect(value().tags).toEqual(['b', 'c', 'a'])
    vi.useRealTimers()
  })
})

describe('choosing', () => {
  it('offers what the schema knows, and what the project knows', async () => {
    open(
      { block: 'stone' },
      {
        shape: { block: { types: ['string'], options: [{ value: 'stone' }, { value: 'dirt' }] } },
        host: { options: () => Promise.resolve([{ value: 'salp:lamp' }]) }
      }
    )
    view.go(0)
    press('Enter')
    await Promise.resolve()
    type('lam')
    press('ArrowDown')
    press('Enter')
    expect(value().block).toBe('salp:lamp')
    press('Enter')
    type('anything')
    press('Enter')
    expect(value().block).toBe('anything')
  })

  it('adds a setting and goes on with its value', () => {
    open({ name: 'Cow' }, { shape: { name: { types: ['string'] }, legs: { types: ['integer'] } } })
    view.go(0)
    press('Enter', { metaKey: true })
    const input = document.activeElement as HTMLInputElement
    expect(input.placeholder).toBe('Find a setting')
    input.value = 'leg'
    input.dispatchEvent(new Event('input'))
    press('Enter')
    expect(value()).toEqual({ name: 'Cow', legs: 0 })
    expect(isTyping()).toBe(true)
    type('4')
    press('Enter')
    expect(value().legs).toBe(4)
  })

  it('takes any name where every name is fine', () => {
    open({ a: 1 })
    view.go(0)
    press('Enter', { metaKey: true })
    const input = document.activeElement as HTMLInputElement
    input.value = 'b'
    input.dispatchEvent(new Event('input'))
    press('Enter')
    expect(value()).toEqual({ a: 1, b: 0 })
  })
})

describe('choosing without typing', () => {
  const KINDS = {
    kind: { types: ['string' as const], options: [{ value: 'cow' }, { value: 'pig' }] }
  }

  it('shows no empty list below the field', () => {
    open({ kind: 'cow' }, { shape: KINDS })
    const list = view.element.querySelector<HTMLElement>('.form-picker')!
    view.go(0)
    press('Enter')
    expect(list.hidden).toBe(false)
    type('asd')
    expect(list.hidden).toBe(true)
    type('pi')
    expect(list.hidden).toBe(false)
  })

  it('leaves a value alone that is not in the list', () => {
    open({ kind: 'my:own' }, { shape: KINDS })
    view.go(0)
    press('Enter')
    press('Enter')
    expect(value()).toEqual({ kind: 'my:own' })
    expect(view.field.isOpen).toBe(false)
    press('Enter')
    type('')
    press('Enter')
    expect(value()).toEqual({ kind: '' })
  })

  it('keeps what somebody has chosen when more arrives', async () => {
    const options = () => Promise.resolve([{ value: 'salp:bee' }])
    open({ kind: 'my:own' }, { shape: KINDS, host: { options } })
    view.go(0)
    press('Enter')
    press('ArrowDown')
    await Promise.resolve()
    press('Enter')
    expect(value()).toEqual({ kind: 'cow' })
  })

  it('takes the input into the sheet of a phone, and gives it back', () => {
    open({ kind: 'cow' }, { shape: KINDS })
    view.setLayout(true, true)
    view.go(0)
    press('Enter')
    expect(view.field.input.closest('.form-sheet')).not.toBeNull()
    expect(document.activeElement).toBe(view.field.input)
    type('pig')
    press('Enter')
    expect(value()).toEqual({ kind: 'pig' })
    expect(view.field.input.parentElement).toBe(view.rowsElement)
  })
})

describe('edits while something else happens', () => {
  it('drags the number that a finger is on, also if a new setting comes before it', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    const shape = { g: { types: ['object' as const] } }
    open({ g: {}, n: 500, w: 30 }, { shape, open: ['/g'] })
    const inner = emptyFormSchema({
      types: ['object'],
      properties: [{ name: 'must', required: true, schema: emptyFormSchema({ types: ['string'] }) }]
    })
    const handle = view.form.placeAt(row('g')).handle
    view.form.setModels([handle], [inner], document_.version)
    view.flush()
    view.go(row('g') + 1)
    press('Enter')
    type('new')
    const target = line('w').children[1]!
    const touch = { pointerType: 'touch' }
    pointer(target, 'pointerdown', 100, 10, touch)
    pointer(target, 'pointermove', 108, 10, touch)
    pointer(target, 'pointerup', 108, 10, touch)
    expect(value()).toEqual({ g: { must: 'new' }, n: 500, w: 32 })
    vi.useRealTimers()
  })

  it('clicks what the pointer went down on', () => {
    open({ a: 5, b5: false, c5: false })
    view.form.setQuery('5')
    view.go(0)
    press('Enter')
    type('6')
    const target = line('b5').children[1]!
    pointer(target, 'pointerdown', 100, 10)
    view.field.finish(true)
    view.flush()
    click(target)
    expect(value()).toEqual({ a: 6, b5: true, c5: false })
  })

  it('leaves the ends of lines alone', () => {
    open({ text: 'a\r\nb' })
    view.go(0)
    press('Enter')
    press('Enter')
    expect(document_.version).toBe(0)
    press('Enter')
    type('a\nc')
    press('Enter')
    expect(value()).toEqual({ text: 'a\r\nc' })
  })

  it('goes on with a value that the search found by its old number', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    open({ a: 5, b: 1 })
    view.form.setQuery('5')
    view.go(0)
    press('Enter')
    press('ArrowUp')
    press('ArrowUp')
    expect(isTyping()).toBe(true)
    press('Enter')
    expect(value().a).toBe(7)
    view.form.setQuery('7')
    const target = line('a').children[1]!
    pointer(target, 'pointerdown', 100, 10)
    for (const x of [120, 140]) {
      pointer(target, 'pointermove', x, 10)
      vi.advanceTimersToNextFrame()
    }
    pointer(target, 'pointerup', 140, 10)
    expect(value().a).toBe(17)
    vi.useRealTimers()
  })

  it('gives the focus back, and no row the next key, if the value is gone', () => {
    open()
    view.go(row('health'))
    press('Enter')
    view.form.remove([view.form.tape.find('/health')])
    expect(document.activeElement).toBe(view.element)
    expect(view.form.active).toBe(NONE)
  })

  it('tells screen readers only about an element that shows the active row', () => {
    open(Object.fromEntries(Array.from({ length: 500 }, (_, at) => [`key_${at}`, at])))
    view.go(3)
    view.flush()
    expect(view.element.hasAttribute('aria-activedescendant')).toBe(true)
    view.element.scrollTop = 6000
    view.element.dispatchEvent(new Event('scroll'))
    expect(view.element.hasAttribute('aria-activedescendant')).toBe(false)
  })

  it('offers fixes only where they can do something', () => {
    open({ a: 1 })
    const fixes = [{ title: 'Remove', edit: { kind: 'remove' as const, pointer: '/a' } }]
    view.form.setIssues(new Map([['/a', [{ message: 'Bad', severity: 'error', fixes }]]]))
    view.go(0)
    const fix = () => menuOf(view)[0]!.find(({ id }) => id.startsWith('fix'))
    view.form.isReadonly = true
    view.refresh()
    expect(fix()).toBeUndefined()
    view.form.isReadonly = false
    view.refresh()
    fix()!.run()
    expect(value()).toEqual({})
  })

  it('applies the chosen edit and ignores a withdrawn edit with the same title', () => {
    open({ a: 1 })
    const offer = (second: number) => {
      const fixes = [2, second].map(value => ({
        title: 'Replace',
        edit: { kind: 'set' as const, pointer: '/a', value }
      }))
      view.form.setIssues(new Map([['/a', [{ message: 'Bad', severity: 'error', fixes }]]]))
    }
    offer(3)
    view.go(0)
    const stale = menuOf(view)[0]![1]!
    offer(4)
    stale.run()
    expect(value()).toEqual({ a: 1 })
    menuOf(view)[0]![1]!.run()
    expect(value()).toEqual({ a: 4 })
  })

  it('fixes the number that was chosen, although others have the same fix', () => {
    const size = { constraints: { min_items: 3, max_items: 3 } }
    open({ size: [-1, -1, 2] }, { shape: { size } })
    const issue = (pointer: string) => {
      const fixes = [{ title: 'To 0', edit: { kind: 'set' as const, pointer, value: 0 } }]
      return [pointer, [{ message: 'Too low.', severity: 'error' as const, fixes }]] as const
    }
    view.form.setIssues(new Map([issue('/size/0'), issue('/size/1')]))
    view.go(0)
    view.flush()
    expect(line('size').getAttribute('aria-description')).toBe(
      'Number 1: Too low. Number 2: Too low.'
    )
    const fixes = menuOf(view)[0]!
    expect(fixes.map(({ label }) => label)).toEqual(['Number 1: To 0', 'Number 2: To 0'])
    fixes[1]!.run()
    expect(value()).toEqual({ size: [-1, 0, 2] })
  })

  it('draws a line under what is wrong, or under the name if there is no text', () => {
    open({ text: 'cow', empty: '', is_on: true, group: { a: 1 }, list: [] })
    const issue = (severity: 'error' | 'warning') => [{ message: 'Bad', severity }]
    view.form.setIssues(
      new Map([
        ['/text', issue('warning')],
        ['/empty', issue('error')],
        ['/is_on', issue('error')],
        ['/group/a', issue('error')]
      ])
    )
    const look = (name: string) =>
      [...line(name).classList].filter(name => /^form-(error|warning|wrong-name)$/.test(name))
    expect(look('text')).toEqual(['form-warning'])
    expect(look('empty')).toEqual(['form-error', 'form-wrong-name'])
    expect(look('is_on')).toEqual(['form-error', 'form-wrong-name'])
    expect(look('group')).toEqual([])
    view.form.setOpen(view.form.tape.find('/group'), false)
    expect(line('group').dataset.count).toBe('1')
    expect(look('list')).toEqual([])
  })
})

describe('a phone', () => {
  it('goes back with a swipe on an empty page', () => {
    open({ empty: {} })
    view.setLayout(true, true)
    view.enter(view.form.tape.find('/empty'))
    Object.defineProperty(view.element, 'clientWidth', { value: 300 })
    const touch = { pointerType: 'touch' }
    pointer(view.element, 'pointerdown', 50, 10, touch)
    pointer(view.element, 'pointermove', 250, 12, touch)
    pointer(view.element, 'pointerup', 250, 12, touch)
    expect(view.form.isAtTop).toBe(true)
  })

  it('shows one group at a time', () => {
    open()
    view.setLayout(true, true)
    expect(names()).toEqual(['Name', 'Health', 'Is baby', 'Size', 'Loot', 'Tags'])
    click(line('loot').children[0]!)
    expect(names()).toEqual(['Table', 'Count'])
    view.leave()
    expect(view.form.active).toBe(row('loot'))
  })

  it('shows the problem of its group after one of another group is gone', () => {
    open({ a: 0, b: {} })
    view.setLayout(true, true)
    const issue = (message: string) => [{ message, severity: 'error' as const }]
    view.form.setIssues(
      new Map([
        ['/a', issue('Of A')],
        ['/b', issue('Of B')]
      ])
    )
    view.enter(view.form.tape.find('/b'))
    view.flush()
    expect(names()).toContain('Of B')
    view.form.setIssues(new Map([['/b', issue('Of B')]]))
    view.flush()
    expect(names()).toContain('Of B')
  })

  it('removes a row with a swipe', () => {
    open()
    view.setLayout(true, true)
    const target = line('health').children[0]!
    Object.defineProperty(view.element, 'clientWidth', { value: 300 })
    pointer(target, 'pointerdown', 250, 10, { pointerType: 'touch' })
    pointer(target, 'pointermove', 60, 12, { pointerType: 'touch' })
    pointer(target, 'pointerup', 60, 12, { pointerType: 'touch' })
    expect(value()).not.toHaveProperty('health')
  })
})

it('says what can be done with a row', () => {
  open(ENTITY, { shape: { name: { types: ['string', 'object'] } } })
  view.go(row('name'))
  const items = menuOf(view).flat()
  expect(items.map(({ label }) => label)).toContain('Change to a group')
  items.find(({ id }) => id === 'type-object')!.run()
  expect(value().name).toEqual({})
})

it('opens the menu of a row with its items', () => {
  const menu = vi.fn()
  open(ENTITY, { host: { menu } })
  click(line('health').children[0]!)
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
  line('name').dispatchEvent(event)
  expect(menu).toHaveBeenCalledOnce()
  expect(view.form.active).toBe(row('name'))
  expect(event.defaultPrevented).toBe(false)
})

function openComments(source: string) {
  document_ = new EditorDocument(source)
  view = new FormView(new FormDocument(document_, { comments: true }), {})
  document.body.append(view.element)
  view.flush()
  view.focus()
  return view.form
}

it('draws comments in order, folds the ones inside a group and edits through shared history', () => {
  const source = '// heading\n{\n/*one\ntwo*/ "a":1, // note\n "b":[/* nested */2]}'
  const form = openComments(source)
  expect(names()).toEqual(['// heading', '/*one', 'two*/', 'A', 'B', '/* nested */', '1'])
  const annotation = line('a').querySelector('.form-annotation')!
  expect(annotation.textContent).toBe('// note')
  click(annotation)
  type(' changed')
  press('Enter')
  expect(document_.text.toString()).toBe(source.replace('note', 'changed'))
  form.undo()
  expect(document_.text.toString()).toBe(source)
  form.setOpen(form.tape.find('/b'), false)
  expect(names()).not.toContain('/* nested */')
  form.setOpen(form.tape.find('/b'), true)
  expect(names()).toContain('/* nested */')
  view.go(2)
  press('Enter')
  type('new\nbody')
  press('Enter')
  expect(document_.text.toString()).toBe(source.replace('one\ntwo', 'new\nbody'))
})

it('rejects broken delimiters, stale drafts and readonly comment edits', () => {
  const source = '{/* test */"a":1}'
  const form = openComments(source)
  view.go(0)
  press('Enter')
  type('oops */')
  press('Enter')
  expect(view.field.input.getAttribute('aria-invalid')).toBe('true')
  insert('/* first */')
  view.field.finish(true)
  expect(document_.text.toString()).toBe('{/* first *//* test */"a":1}')
  form.isReadonly = true
  view.go(0)
  view.focus()
  press('Enter')
  expect(view.field.isOpen).toBe(false)
})

it('ends new lines of a comment the way the file does', () => {
  openComments('{\r\n/* note */\r\n"a":1}')
  view.go(0)
  press('Enter')
  type(' one\ntwo ')
  view.field.finish(true)
  expect(document_.text.toString()).toBe('{\r\n/* one\r\ntwo */\r\n"a":1}')
})

it('keeps the draft of a comment that edits elsewhere move, and gives the focus back', () => {
  const form = openComments('{"n":1,"a":{"b":1}, // keep\n /* note */ "c":2}')
  view.go(form.rows.count - 2)
  press('Enter')
  type(' mine ')
  document_.edit({ changes: [{ from: 5, to: 6, insert: document_.text.create('1000') }] })
  insert('"new":0, /* other */')
  expect(isTyping()).toBe(true)
  press('Enter')
  expect(document_.text.toString()).toBe(
    '{"new":0, /* other */"n":1000,"a":{"b":1}, // keep\n /* mine */ "c":2}'
  )
  click(line('a').querySelector('.form-annotation')!)
  type(' lost')
  const from = document_.text.toString().indexOf('keep')
  document_.edit({ changes: [{ from, to: from + 4, insert: document_.text.create('theirs') }] })
  expect(view.field.isOpen).toBe(false)
  expect(document.activeElement).toBe(view.element)
  expect(document_.text.toString()).toContain('// theirs\n')
})

it('restores the comment that was chosen after edits that move or remove others', () => {
  const form = openComments('{"a":{}, /*"x":1,*/ "b":0, /*"y":2,*/ "c":0 /*one\ntwo*/}')
  view.go(form.rows.count - 1)
  expect(form.label(form.active)).toBe('Comment')
  insert('/* new */')
  expect(form.commentLine(form.active)).toBe('two*/')
  form.remove([form.tape.find('/a')])
  expect(form.commentLine(form.active)).toBe('two*/')

  const chosen = view.rowsElement.querySelectorAll('.form-restore > .form-value')
  view.flush()
  const target = [...chosen].find(value => value.parentElement!.textContent!.includes('"y"'))!
  pointer(target, 'pointerdown', 0, 0)
  insert('\n//"z":3\n')
  pointer(target, 'pointerup', 0, 0)
  click(target)
  expect(form.tape.find('/y')).not.toBe(NONE)
  expect(form.tape.find('/z')).toBe(NONE)
  expect(form.tape.find('/x')).toBe(NONE)
})

it('drags a setting past the comments between others', () => {
  const form = openComments('{"a":1,\n// one\n"b":2,\n/* two */\n"c":3\n// end\n}')
  const drag = (name: string, y: number) => {
    const target = line(name).children[0]!
    pointer(target, 'pointerdown', 10, row(name) * 28)
    pointer(target, 'pointermove', 12, y)
    pointer(target, 'pointerup', 12, y)
  }
  drag('a', 5 * 28)
  expect(form.tape.keyText(form.tape.lastOf(0))).toBe('a')
  drag('a', 0)
  expect(form.tape.keyText(1)).toBe('a')
})

it('keeps comments outside a relisted group aligned and limits the DOM to the viewport', () => {
  const form = openComments('{"a":{ "b":1 }, // a\n "c":2 // c\n}')
  insert(' ')
  const at = form.tape.memberStart(form.tape.find('/a/b'))
  document_.edit({ changes: [{ from: at, to: at, insert: document_.text.create('// inner\n') }] })
  expect(names()).toEqual(['A', '// inner', 'B', 'C'])
  expect(line('a').querySelector('.form-annotation')!.textContent).toBe('// a')
  expect(line('c').querySelector('.form-annotation')!.textContent).toBe('// c')
  insert('// note\n'.repeat(10000))
  view.flush()
  expect(form.rows.count).toBeGreaterThan(10000)
  expect(view.rowsElement.querySelectorAll('.form-row').length).toBeLessThan(60)
})

it.each([
  '{"x":1,"b":2}',
  '{"a":1, "x" : [1,{"c":3}], "b":2}',
  '{"a":1 /* keep */, // lead\r\n "x":true // end\r\n}',
  '{"x": {"inner": [/* kept */ "*/", "a*/b", 1.0e2]},}',
  '{"x":null}',
  '{"a":1,"x":2 /* after */, "b":3}'
])('round trips the authored property in %s', source => {
  const form = openComments(source)
  view.go(row('x'))
  expect(
    menuOf(view)
      .flat()
      .some(item => item.label === 'Comment out')
  ).toBe(true)
  for (let n = 0; n < 2; n++) {
    press('/', { ctrlKey: true })
    expect(form.isBroken).toBe(false)
    expect(form.tape.find('/x')).toBe(NONE)
    view.flush()
    const restore = view.rowsElement.querySelector('.form-restore > .form-value')
    expect(restore?.textContent).toBe('Restore')
    if (n) click(restore!)
    else press('/', { metaKey: true })
    expect(document_.text.toString()).toBe(source)
  }
  form.undo()
  expect(form.tape.find('/x')).toBe(NONE)
  form.undo()
  expect(document_.text.toString()).toBe(source)
})

it('restores a property right away that has a comment before its value', () => {
  const source = '{"a": /* k */ 1}'
  const form = openComments(source)
  view.go(row('a'))
  press('/', { ctrlKey: true })
  expect(form.tape.find('/a')).toBe(NONE)
  press('/', { ctrlKey: true })
  expect(document_.text.toString()).toBe(source)
})

it('restores a hand-written nested line comment, repairing missing commas', () => {
  const form = openComments('{"a":[{"b":1\n// "x":2\r\n}]}')
  view.flush()
  click(view.rowsElement.querySelector('.form-restore > .form-value')!)
  expect(document_.text.toString()).toBe('{"a":[{"b":1,\n"x":2\r\n}]}')
  expect(form.isBroken).toBe(false)
})

it.each(['{/*"x":1,"y":2*/}', '{"x":1,/*"x":2*/}', '{/*"x":1// note*/}', '{/*ordinary*/}'])(
  'explains unsafe restores in %s',
  source => {
    openComments(source)
    const error = vi.fn()
    view.host.commentError = error
    view.go(source.startsWith('{"') ? 1 : 0)
    press('/', { ctrlKey: true })
    expect(error).toHaveBeenCalled()
    expect(document_.text.toString()).toBe(source)
  }
)

it('leaves read-only and malformed documents alone', () => {
  open({ x: 1 }, { comments: true, shape: { x: { readOnly: true } } })
  view.go(row('x'))
  press('/', { ctrlKey: true })
  expect(value()).toEqual({ x: 1 })
  insert('!')
  expect(view.form.isBroken).toBe(true)
  expect(
    menuOf(view)
      .flat()
      .some(item => item.id === 'toggleComment')
  ).toBe(false)
})

it('restores a trailing line property without mistaking commas in comments for separators', () => {
  const form = openComments('{"a":1 // "x":2,\n/* , */ , "b":3}')
  view.go(1)
  press('/', { ctrlKey: true })
  expect(document_.text.toString()).toBe('{"a":1, "x":2\n/* , */ , "b":3}')
  expect(form.active).toBe(row('x'))
})

it('recycles rows when scrolling in both directions', () => {
  open(Array.from({ length: 5000 }, (_, i) => i))
  for (const at of [100, 101, 102, 101, 100, 4998, 0]) {
    view.element.scrollTop = at * 28
    view.element.dispatchEvent(new Event('scroll'))
    expect(names()).toContain(String(at + 1))
  }
})

it('uses the row schema for hover and only describes the settled row', () => {
  vi.useFakeTimers()
  try {
    open(ENTITY, { shape: { loot: { description: 'Drops' } } })
    const schema = vi.spyOn(view.form.values, 'schemaAt')
    const first = line('name').firstElementChild!
    const second = line('loot').firstElementChild!
    pointer(first, 'pointerover', 0, 0)
    pointer(second, 'pointerover', 0, 0)
    expect(schema).not.toHaveBeenCalled()
    expect(second.hasAttribute('title')).toBe(false)
    vi.advanceTimersByTime(180)
    expect(first.hasAttribute('title')).toBe(false)
    expect(second.getAttribute('title')).toContain('Drops')
  } finally {
    vi.useRealTimers()
  }
})
