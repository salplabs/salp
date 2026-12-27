import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal, createStore, flush, OBSERVE } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyFormEditToValue,
  emptyFormSchema,
  type FormSchema,
  type FormEdit
} from '@salpland/editor-json-form'
import { SolidJsonForm, type JsonFormHandle } from './SolidJsonForm'

const cleanups: Array<() => void> = []
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach(cleanup => cleanup())
)
function form(value: unknown, schema: FormSchema, extra: Record<string, unknown> = {}) {
  const edits = vi.fn<(edit: FormEdit) => void>()
  let handle: JsonFormHandle | null = null
  const [current, setCurrent] = createSignal(value)
  const [readOnly, setReadOnly] = createSignal(false)
  const view = render(() => (
    <SolidJsonForm
      {...extra}
      schema={schema}
      value={current()}
      readOnly={readOnly()}
      onEdit={edit => {
        edits(edit)
        setCurrent(previous => applyFormEditToValue(previous, edit))
      }}
      ref={next => {
        handle = next
      }}
    />
  ))
  cleanups.push(view.unmount)
  flush()
  return { view, edits, current, setReadOnly, handle: () => handle! }
}
const property = (name: string, schema: FormSchema) => ({ name, required: false, schema })
describe('native schema-driven JSON form', () => {
  it('reports only mounted rows of a virtual form for schema loading', () => {
    const onRows = vi.fn()
    const value = Object.fromEntries(
      Array.from({ length: 400 }, (_, index) => [`key_${index}`, { nested: index }])
    )
    form(value, emptyFormSchema({ types: ['object'] }), { virtual: true, onRows })
    const reported = onRows.mock.calls.at(-1)?.[0] as Array<{ pointer: string }>
    expect(reported.length).toBeGreaterThan(0)
    expect(reported.length).toBeLessThan(100)
    expect(reported.some(row => row.pointer === '/key_399')).toBe(false)
  })
  it.each([30, 2.5])('leaves an untouched integer field with value %s unchanged on blur', value => {
    const f = form(
      { health: value },
      emptyFormSchema({
        types: ['object'],
        properties: [
          property(
            'health',
            emptyFormSchema({ types: ['integer'], constraints: { minimum: 0, maximum: 20 } })
          )
        ]
      })
    )
    const input = f.view.getByRole('textbox', { name: 'Health' })
    input.focus()
    input.blur()
    flush()
    expect(f.edits).not.toHaveBeenCalled()
    expect(input).toHaveProperty('value', String(value))
    input.focus()
    fireEvent.input(input, { target: { value: '21' } })
    flush()
    input.blur()
    flush()
    expect(f.current()).toEqual({ health: 20 })
  })

  it.each(['dynamic', 'optional'])(
    'prefers the exact %s key on Enter over a substring match',
    async kind => {
      const names = ['angle_offset', 'offset']
      const schema = emptyFormSchema({ types: ['integer'], default: 5 })
      const f = form(
        {},
        emptyFormSchema({
          types: ['object'],
          ...(kind === 'dynamic'
            ? {
                dynamic: {
                  schema,
                  keyPatterns: [],
                  keyPatternRequired: false,
                  namePatterns: [],
                  keySuggestions: names
                }
              }
            : { properties: names.map(name => property(name, schema)) })
        }),
        { optionalProperties: 'menu' }
      )
      fireEvent.click(f.view.getByRole('button', { name: /Add property/ }))
      flush()
      const input = await screen.findByRole('textbox', { name: 'Property name' })
      fireEvent.input(input, { target: { value: 'offset' } })
      flush()
      fireEvent.keyDown(input, { key: 'Enter' })
      flush()
      expect(f.current()).toEqual({ offset: 5 })
    }
  )

  it('evaluates and clamps numeric input, commits only on Enter, and respects a changed readonly guard', () => {
    const capture = OBSERVE!.diagnostics.capture()
    const f = form(
      { health: 10 },
      emptyFormSchema({
        types: ['object'],
        properties: [
          property(
            'health',
            emptyFormSchema({ types: ['integer'], constraints: { minimum: 0, maximum: 20 } })
          )
        ]
      })
    )
    const input = f.view.getByRole('textbox', { name: 'Health' })
    fireEvent.input(input, { target: { value: '6*7' } })
    flush()
    expect(f.edits).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    flush()
    expect(f.current()).toEqual({ health: 20 })
    f.setReadOnly(true)
    flush()
    fireEvent.input(input, { target: { value: '2' } })
    flush()
    fireEvent.keyDown(input, { key: 'Enter' })
    flush()
    expect(f.current()).toEqual({ health: 20 })
    expect(input).toHaveProperty('disabled', true)
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|NO_OWNER|PRIMITIVE_IN_EFFECT_CALLBACK/.test(event.code)
      )
    ).toEqual([])
    capture.stop()
  })
  it('keeps enum widgets lazy and preserves typed values when a choice is selected', async () => {
    const f = form(
      { mode: '1' },
      emptyFormSchema({
        types: ['object'],
        properties: [
          property(
            'mode',
            emptyFormSchema({
              types: ['string', 'integer'],
              options: [
                { value: 1, label: 'One' },
                { value: 2, label: 'Two' }
              ]
            })
          )
        ]
      })
    )
    expect(f.view.queryByRole('combobox', { name: 'Mode' })).toBeNull()
    fireEvent.click(f.view.getByRole('button', { name: 'Mode' }))
    flush()
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Mode' }).getAttribute('aria-expanded')).toBe(
        'true'
      )
    )
    await waitFor(() => expect(screen.getByRole('option', { name: 'Two' })).toBeTruthy())
    fireEvent.click(screen.getByRole('option', { name: 'Two' }))
    flush()
    expect(f.current()).toEqual({ mode: 2 })
    expect(f.edits).toHaveBeenLastCalledWith({ kind: 'set', pointer: '/mode', value: 2 })
  })
  it('adds an optional property, applies diagnostic fixes, and keeps another field owner intact', async () => {
    const f = form(
      { name: 'Bee' },
      emptyFormSchema({
        types: ['object'],
        properties: [
          property('name', emptyFormSchema({ types: ['string'] })),
          property('enabled', emptyFormSchema({ types: ['boolean'], default: true }))
        ]
      }),
      {
        optionalProperties: 'menu',
        diagnostics: new Map([
          [
            '/name',
            [
              {
                severity: 'warning',
                message: 'Use `Fox` instead.',
                fixes: [{ title: 'Use Fox', edit: { kind: 'set', pointer: '/name', value: 'Fox' } }]
              }
            ]
          ]
        ])
      }
    )
    const name = f.view.getByRole('textbox', { name: 'Name' })
    fireEvent.click(f.view.getByRole('button', { name: 'Use Fox' }))
    flush()
    expect(f.current()).toEqual({ name: 'Fox' })
    const add = f.view.getByRole('button', { name: /Add property/ })
    fireEvent.click(add)
    flush()
    // The menu and the one-click suggestion both add the same property.
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: /Enabled/ }))
    flush()
    expect(f.current()).toEqual({ name: 'Fox', enabled: true })
    expect(f.view.getByRole('textbox', { name: 'Name' })).toBe(name)
  })
  it('reorders a row by dragging its handle onto a sibling, and drops nothing on a click', async () => {
    const f = form({ a: 1, b: 2, c: 3 }, emptyFormSchema({ types: ['object'] }))
    const row = (pointer: string) =>
      f.view.container.querySelector<HTMLElement>(`[data-pointer="${pointer}"]`)!
    const handle = row('/a').querySelector<HTMLElement>('[data-drag-handle]')!
    const at = { clientX: 10, clientY: 10, pointerId: 1, button: 0, buttons: 1, isPrimary: true }
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    fireEvent.pointerDown(handle, at)
    fireEvent.pointerUp(document, { ...at, buttons: 0 })
    await frame()
    expect(f.edits).not.toHaveBeenCalled()
    const target = row('/c')
    target.getBoundingClientRect = () => ({ top: 0, height: 20, bottom: 20 }) as DOMRect
    const fromPoint = vi.spyOn(document, 'elementFromPoint').mockReturnValue(target)
    try {
      fireEvent.pointerDown(handle, at)
      fireEvent.pointerMove(document, { ...at, clientY: 18 })
      await frame()
      await frame()
      flush()
      expect(target.querySelector('.bottom-0')).toBeTruthy()
      fireEvent.pointerUp(document, { ...at, clientY: 18, buttons: 0 })
      await frame()
      flush()
    } finally {
      fromPoint.mockRestore()
    }
    expect(f.edits).toHaveBeenCalledWith({
      kind: 'reorder',
      pointer: '/a',
      target: '/c',
      placement: 'after'
    })
    expect(Object.keys(f.current() as object)).toEqual(['b', 'c', 'a'])
  })
  it('explains a new name the schema or a sibling rules out when renaming', () => {
    const f = form(
      { 'animation.walk': 1, 'animation.run': 2 },
      emptyFormSchema({
        types: ['object'],
        dynamic: {
          schema: emptyFormSchema({ types: ['integer'] }),
          keyPatterns: [],
          keyPatternRequired: false,
          namePatterns: [{ pattern: '^animation\\.', message: 'Start with `animation.`.' }],
          keySuggestions: []
        }
      })
    )
    fireEvent.dblClick(f.view.getByText('Animation walk'))
    flush()
    const rename = (name: string) => {
      const input = f.view.getByRole('textbox', { name: 'New name' })
      fireEvent.input(input, { target: { value: name } })
      flush()
      fireEvent.keyDown(input, { key: 'Enter' })
      flush()
    }
    rename('walk')
    expect(f.view.getByText(/`walk` is not a valid name\. Start with/)).toBeTruthy()
    rename('animation.run')
    expect(f.view.getByText('An entry with that name already exists.')).toBeTruthy()
    expect(f.edits).not.toHaveBeenCalled()
    rename('animation.sneak')
    expect(f.edits).toHaveBeenCalledWith({
      kind: 'rename',
      pointer: '/animation.walk',
      key: 'animation.sneak'
    })
  })
  it('offers the next likely properties as one-click suggestions', () => {
    const f = form(
      { name: 'Bee' },
      emptyFormSchema({
        types: ['object'],
        properties: [
          property('name', emptyFormSchema({ types: ['string'] })),
          property('enabled', emptyFormSchema({ types: ['boolean'], default: true }))
        ]
      }),
      { optionalProperties: 'menu' }
    )
    fireEvent.click(f.view.getByRole('button', { name: 'Add Enabled' }))
    flush()
    expect(f.current()).toEqual({ name: 'Bee', enabled: true })
    expect(f.view.queryByRole('button', { name: 'Add Enabled' })).toBeNull()
  })
  it('honors the host shortcut matcher without retaining overridden defaults or consuming keys in fields', async () => {
    const f = form({ alpha: 'A', beta: 'B' }, emptyFormSchema(), {
      commandForKey: (event: KeyboardEvent) => (event.key === 'j' ? 'nextRow' : undefined)
    })
    const selectedPointer = () =>
      f.view.container.querySelector('[aria-selected="true"]')?.getAttribute('data-pointer')
    // ui-sdk links the rows a microtask after they mount; focus entering a row selects it.
    await Promise.resolve()
    flush()
    const alpha = f.view.getByRole('treeitem', { name: 'Alpha' })
    alpha.focus()
    flush()
    expect(selectedPointer()).toBe('/alpha')
    // The host's matcher replaces the tree's own arrow keys.
    fireEvent.keyDown(alpha, { key: 'ArrowDown' })
    flush()
    expect(selectedPointer()).toBe('/alpha')
    fireEvent.keyDown(alpha, { key: 'j' })
    flush()
    expect(selectedPointer()).toBe('/beta')
    fireEvent.keyDown(f.view.getByRole('textbox', { name: 'Beta' }), { key: 'j' })
    flush()
    expect(selectedPointer()).toBe('/beta')
  })
  it('scrolls leading content with the rows while keeping it out of the tree', () => {
    const f = form({ alpha: 'A' }, emptyFormSchema(), {
      virtual: true,
      leading: <section aria-label="Header">Header</section>
    })
    const header = f.view.getByRole('region', { name: 'Header' })
    const tree = f.view.getByRole('tree')
    expect(header.closest('[data-json-form-viewport]')).toBe(
      tree.closest('[data-json-form-viewport]')
    )
    expect(tree.contains(header)).toBe(false)
  })
  it('bounds a large form DOM and reveals an offscreen selected row through its public handle', () => {
    const source = Object.fromEntries(
      Array.from({ length: 1000 }, (_, index) => [`field_${index}`, `Value ${index}`])
    )
    const f = form(source, emptyFormSchema(), { virtual: true })
    expect(f.view.getAllByRole('textbox').length).toBeLessThan(40)
    f.handle().reveal('/field_999')
    flush()
    expect(f.view.getByRole('textbox', { name: 'Field 999' })).toBeTruthy()
    expect(f.view.getAllByRole('textbox').length).toBeLessThan(40)
  })
})

it('keeps reconciled vector values tracked while preserving their input owners', () => {
  const capture = OBSERVE!.diagnostics.capture()
  let update!: (value: number) => void
  const schema = emptyFormSchema({
    types: ['object'],
    properties: [
      property(
        'format_version',
        emptyFormSchema({
          types: ['array'],
          constraints: { minItems: 3, maxItems: 3 },
          items: emptyFormSchema({ types: ['integer'] })
        })
      )
    ]
  })
  const view = render(() => {
    const [state, setState] = createStore({ value: { format_version: [1, 20, 50] } })
    update = value =>
      setState(draft => {
        draft.value.format_version[2] = value
      })
    return <SolidJsonForm schema={schema} value={state.value} />
  })
  try {
    flush()
    const input = view.getByRole('textbox', { name: 'Format version Patch' }) as HTMLInputElement
    expect(input.value).toBe('50')
    update(60)
    flush()
    expect(view.getByRole('textbox', { name: 'Format version Patch' })).toBe(input)
    expect(input.value).toBe('60')
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|NO_OWNER/.test(event.code)
      )
    ).toEqual([])
  } finally {
    view.unmount()
    capture.stop()
  }
})
