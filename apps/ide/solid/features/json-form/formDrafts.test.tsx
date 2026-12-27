import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { emptyFormSchema, type FormIssue } from '@salpland/editor-json-form'
import { describe, expect, it, vi } from 'vitest'
import { SolidJsonForm } from './SolidJsonForm'

const numberSchema = emptyFormSchema({ types: ['number'] })

describe('schema-form draft ownership', () => {
  it.each([
    {
      widget: 'text' as const,
      value: 'before',
      draft: 'unfinished',
      next: 'external',
      label: 'Value'
    },
    { widget: 'number' as const, value: 2, draft: '6*7', next: 5, label: 'Value' },
    { widget: 'vector' as const, value: [1, 2, 3], draft: '17', next: [4, 5, 6], label: 'Value X' }
  ])(
    'keeps the $widget draft and focused control through metadata updates, then admits actual source changes',
    ({ widget, value, draft, next, label }) => {
      const edits = vi.fn()
      const [schema, setSchema] = createSignal(
        widget === 'vector'
          ? emptyFormSchema({
              types: ['array'],
              items: numberSchema,
              constraints: { minItems: 3, maxItems: 3 }
            })
          : widget === 'number'
            ? numberSchema
            : emptyFormSchema({ types: ['string'] })
      )
      const [current, setValue] = createSignal(value)
      const [diagnostics, setDiagnostics] = createSignal(new Map<string, FormIssue[]>())
      const view = render(() => (
        <SolidJsonForm
          rootPointer="/value"
          rootLabel="Value"
          schema={schema()}
          value={current()}
          diagnostics={diagnostics()}
          onEdit={edits}
        />
      ))
      try {
        flush()
        const input = view.getByRole('textbox', { name: label }) as HTMLInputElement
        input.focus()
        fireEvent.input(input, { target: { value: draft } })
        flush()
        setSchema({ ...schema(), description: 'Schema arrived' })
        setDiagnostics(new Map([['/value', [{ severity: 'info', message: 'A new diagnostic' }]]]))
        flush()
        expect(view.getByRole('textbox', { name: label })).toBe(input)
        expect(document.activeElement).toBe(input)
        expect(input.value).toBe(draft)
        expect(edits).not.toHaveBeenCalled()
        setValue(next)
        flush()
        expect(input.value).toBe(widget === 'vector' ? '4' : String(next))
      } finally {
        view.unmount()
      }
    }
  )
})

it('buffers color text until commit and preserves alpha when completing a native swatch edit', () => {
  const edit = vi.fn()
  const [schema, setSchema] = createSignal(
    emptyFormSchema({ types: ['string'], constraints: { format: 'color' } })
  )
  const [value, setValue] = createSignal('#11223380')
  const view = render(() => (
    <SolidJsonForm
      rootPointer="/value"
      rootLabel="Value"
      schema={schema()}
      value={value()}
      onEdit={edit}
    />
  ))
  try {
    flush()
    const input = view.getByRole('textbox', { name: 'Value value' }) as HTMLInputElement
    fireEvent.input(input, { target: { value: '#abcdef80' } })
    flush()
    setSchema({ ...schema(), description: 'Color documentation arrived' })
    flush()
    expect(view.getByRole('textbox', { name: 'Value value' })).toBe(input)
    expect(input.value).toBe('#abcdef80')
    expect(edit).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.blur(input)
    expect(edit).toHaveBeenCalledExactlyOnceWith({
      kind: 'set',
      pointer: '/value',
      value: '#abcdef80'
    })
    setValue('#abcdef80')
    flush()
    const swatch = view.getByLabelText('Value swatch')
    fireEvent.input(swatch, { target: { value: '#445566' } })
    flush()
    expect(edit).toHaveBeenCalledTimes(1)
    fireEvent.change(swatch, { target: { value: '#445566' } })
    expect(edit).toHaveBeenLastCalledWith({ kind: 'set', pointer: '/value', value: '#44556680' })
  } finally {
    view.unmount()
  }
})

it('preserves invalid numeric drafts across blur and focus until they are corrected or canceled', () => {
  const edit = vi.fn()
  const view = render(() => (
    <SolidJsonForm
      rootPointer="/value"
      rootLabel="Value"
      schema={numberSchema}
      value={2}
      onEdit={edit}
    />
  ))
  try {
    flush()
    const input = view.getByRole('textbox', { name: 'Value' }) as HTMLInputElement
    input.focus()
    fireEvent.input(input, { target: { value: '8/' } })
    fireEvent.blur(input)
    flush()
    expect(edit).not.toHaveBeenCalled()
    expect(input.value).toBe('8/')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    fireEvent.focus(input)
    flush()
    expect(input.value).toBe('8/')
    fireEvent.input(input, { target: { value: '8/2' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    flush()
    expect(edit).toHaveBeenCalledExactlyOnceWith({ kind: 'set', pointer: '/value', value: 4 })
    expect(input.getAttribute('aria-invalid')).not.toBe('true')
  } finally {
    view.unmount()
  }
})

it('cancels numeric drafts with Escape and steps expressions with arrow-key precision modifiers', () => {
  const edits = vi.fn()
  const [value, setValue] = createSignal(2)
  const view = render(() => (
    <SolidJsonForm
      rootPointer="/value"
      rootLabel="Value"
      schema={numberSchema}
      value={value()}
      onEdit={edit => {
        edits(edit)
        if (edit.kind === 'set') setValue(edit.value as number)
      }}
    />
  ))
  try {
    flush()
    const input = view.getByRole('textbox', { name: 'Value' }) as HTMLInputElement
    input.focus()
    fireEvent.input(input, { target: { value: '99' } })
    flush()
    fireEvent.keyDown(input, { key: 'Escape' })
    flush()
    expect(input.value).toBe('2')
    expect(edits).not.toHaveBeenCalled()
    input.focus()
    fireEvent.input(input, { target: { value: '8/2' } })
    fireEvent.keyDown(input, { key: 'ArrowUp', shiftKey: true })
    flush()
    expect(value()).toBe(5)
    fireEvent.keyDown(input, { key: 'ArrowDown', altKey: true })
    flush()
    expect(value()).toBe(4.99)
  } finally {
    view.unmount()
  }
})
