import { fireEvent, render } from '@solidjs/testing-library'
import { createSignal, createStore, flush, OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vitest'
import type { JsonTransformers as TransformerState } from '@salplabs/ide-runtime/protocol'
import { JsonTransformers } from './JsonTransformers'

it('tracks reconciled transformer offsets before copying the editable comment draft', () => {
  const capture = OBSERVE!.diagnostics.capture()
  let update!: (source: string, start: number, end: number) => void
  const view = render(() => {
    const [state, setState] = createStore<{ source: string; transformers: TransformerState }>({
      source: '/* @omit */\n{}',
      transformers: { comment: { start: 0, end: 11, statements: [] }, catalog: [] }
    })
    update = (source, start, end) =>
      setState(draft => {
        draft.source = source
        draft.transformers.comment!.start = start
        draft.transformers.comment!.end = end
      })
    return (
      <JsonTransformers
        value={state.transformers}
        comment={state.source.slice(
          state.transformers.comment!.start + 2,
          state.transformers.comment!.end - 2
        )}
        issues={[]}
        readOnly={false}
        defaultOpen
        onEdit={vi.fn()}
      />
    )
  })
  try {
    flush()
    fireEvent.click(view.getByRole('button', { name: 'Top-level comment' }))
    flush()
    const input = view.getByLabelText('Top-level comment body') as HTMLTextAreaElement
    expect(input.value).toBe(' @omit ')
    update('  /* @omit extended */\n{}', 2, 22)
    flush()
    expect(view.getByLabelText('Top-level comment body')).toBe(input)
    expect(input.value).toBe(' @omit extended ')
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

it('owns argument drafts per transformer and commits text options once at their editing boundary', () => {
  const edits = vi.fn()
  const initial: TransformerState = {
    comment: {
      start: 0,
      end: 8,
      statements: [
        {
          name: 'first',
          arguments: [],
          options: {},
          argumentLiterals: [],
          optionLiterals: {},
          start: 0,
          end: 0
        },
        {
          name: 'second',
          arguments: [],
          options: {},
          argumentLiterals: [],
          optionLiterals: {},
          start: 0,
          end: 0
        }
      ]
    },
    catalog: [
      {
        name: 'first',
        detail: 'First',
        argumentKind: 'path',
        argumentRequired: false,
        argumentLabel: 'First paths',
        options: [{ name: 'mode', values: [] }]
      },
      {
        name: 'second',
        detail: 'Second',
        argumentKind: 'path',
        argumentRequired: false,
        argumentLabel: 'Second paths',
        options: []
      }
    ]
  }
  const [state, setState] = createSignal(initial)
  const view = render(() => (
    <JsonTransformers
      value={state()}
      source="/* hi */"
      issues={[]}
      readOnly={false}
      defaultOpen
      onEdit={edits}
    />
  ))
  try {
    flush()
    const first = view.getByRole('textbox', { name: 'First paths' }) as HTMLInputElement
    const second = view.getByRole('textbox', { name: 'Second paths' }) as HTMLInputElement
    fireEvent.input(first, { target: { value: './unfinished.json' } })
    flush()
    expect(second.value).toBe('')
    const option = view.getByRole('textbox', { name: 'mode' }) as HTMLInputElement
    fireEvent.input(option, { target: { value: 'custom' } })
    flush()
    fireEvent.click(view.getByRole('button', { name: 'Top-level comment' }))
    flush()
    const comment = view.getByRole('textbox', {
      name: 'Top-level comment body'
    }) as HTMLTextAreaElement
    fireEvent.input(comment, { target: { value: 'unfinished prose' } })
    flush()
    setState({
      ...initial,
      comment: {
        ...initial.comment!,
        statements: initial.comment!.statements.map(statement => ({ ...statement }))
      },
      catalog: initial.catalog.map(entry => ({ ...entry, detail: 'New documentation' }))
    })
    flush()
    expect(view.getByRole('textbox', { name: 'First paths' })).toBe(first)
    expect(first.value).toBe('./unfinished.json')
    expect(option.value).toBe('custom')
    expect(comment.value).toBe('unfinished prose')
    expect(edits).not.toHaveBeenCalled()
    fireEvent.keyDown(option, { key: 'Enter' })
    expect(edits).toHaveBeenCalledExactlyOnceWith({
      kind: 'set',
      index: 0,
      statement: { name: 'first', arguments: [], options: { mode: 'custom' } }
    })
  } finally {
    view.unmount()
  }
})

it('uses the shared collapsed comment editor and retains an unfinished draft when closed', () => {
  const edit = vi.fn()
  const value: TransformerState = { comment: { start: 0, end: 8, statements: [] }, catalog: [] }
  const view = render(() => (
    <JsonTransformers
      value={value}
      source="/* hi */"
      issues={[]}
      readOnly={false}
      defaultOpen
      onEdit={edit}
    />
  ))
  try {
    const disclosure = view.getByRole('button', { name: 'Top-level comment' })
    expect(disclosure.getAttribute('aria-expanded')).toBe('false')
    expect(view.queryByRole('textbox', { name: 'Top-level comment body' })).toBeNull()
    fireEvent.click(disclosure)
    flush()
    const input = view.getByRole('textbox', {
      name: 'Top-level comment body'
    }) as HTMLTextAreaElement
    fireEvent.input(input, { target: { value: 'Unfinished documentation' } })
    flush()
    fireEvent.click(disclosure)
    flush()
    expect(disclosure.getAttribute('aria-expanded')).toBe('false')
    expect((input.closest('[role="region"]') as HTMLElement).hidden).toBe(true)
    fireEvent.click(disclosure)
    flush()
    expect(view.getByRole('textbox', { name: 'Top-level comment body' })).toBe(input)
    expect(input.value).toBe('Unfinished documentation')
    expect(edit).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole('button', { name: 'Save comment' }))
    expect(edit).toHaveBeenCalledExactlyOnceWith({
      kind: 'comment',
      body: 'Unfinished documentation'
    })
  } finally {
    view.unmount()
  }
})

it('starts as a one-line summary so the file fields lead', () => {
  const value: TransformerState = {
    comment: {
      start: 0,
      end: 40,
      statements: [
        {
          name: 'import',
          arguments: ['../templates/hostile.base.json'],
          options: {},
          argumentLiterals: ['../templates/hostile.base.json'],
          optionLiterals: {},
          start: 3,
          end: 38
        }
      ]
    },
    catalog: []
  }
  const view = render(() => (
    <JsonTransformers
      value={value}
      source="/* @import(../templates/hostile.base.json) */"
      issues={[]}
      readOnly={false}
      onEdit={vi.fn()}
    />
  ))
  try {
    const toggle = view.getByRole('button', { name: /Transformers/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toContain('@import hostile.base.json')
    expect(view.queryByRole('button', { name: 'Top-level comment' })).toBeNull()
    fireEvent.click(toggle)
    flush()
    expect(view.getByRole('button', { name: 'Top-level comment' })).toBeTruthy()
  } finally {
    view.unmount()
  }
})
