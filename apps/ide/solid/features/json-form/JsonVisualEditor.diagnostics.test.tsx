import { fireEvent, render, waitFor } from '@solidjs/testing-library'
import { flush, OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vitest'
import type { JsonEditorModel, JsonTransformers } from '@salpland/ide-runtime/protocol'
import { createJsonVisualModel } from './createJsonVisualModel'
import { JsonVisualEditor } from './JsonVisualEditor'

/** The tree hands focus to a row a microtask after it's focused; keys go to that row. */
async function settled() {
  flush()
  await Promise.resolve()
  flush()
  await Promise.resolve()
  flush()
}

const requests = vi.hoisted(() => ({ models: vi.fn(), transformers: vi.fn() }))
vi.mock('@salpland/ide-runtime/browser', async original => ({
  ...(await original<typeof import('@salpland/ide-runtime/browser')>()),
  requestJsonEditorModels: requests.models,
  requestJsonTransformers: requests.transformers
}))

it('mounts async schema, transformer controls and the compact outline without unowned snapshot reads', async () => {
  const source = '/* @omit mode="all" */\n{"mode":"all","settings":{"count":1}}'
  const schema: JsonEditorModel = {
    fileType: 'entity',
    pointer: '',
    properties: [
      {
        name: 'mode',
        values: ['all', 'server'],
        value_descriptions: {},
        value_options: [{ value: 'all' }, { value: 'server' }],
        types: ['string'],
        default_snippets: [],
        deprecated: false,
        do_not_suggest: false,
        read_only: false,
        required: true,
        properties: [],
        items: null
      }
    ],
    allowsDynamicProperties: true,
    dynamicProperties: null,
    valid: true,
    diagnostics: []
  }
  const transformers: JsonTransformers = {
    comment: {
      start: 0,
      end: source.indexOf('*/') + 2,
      statements: [
        {
          name: 'omit',
          arguments: [],
          options: { mode: 'all' },
          argumentLiterals: [],
          optionLiterals: { mode: 'all' },
          start: 3,
          end: 20
        }
      ]
    },
    catalog: [
      {
        name: 'omit',
        detail: 'Omit the file from this build',
        argumentKind: 'none',
        argumentLabel: '',
        argumentDescription: '',
        argumentRequired: false,
        options: [{ name: 'mode', values: ['all', 'server'] }]
      }
    ]
  }
  requests.models.mockResolvedValue([schema])
  requests.transformers.mockResolvedValue(transformers)
  const rectangles = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function () {
      return new DOMRect(0, 0, this.classList.contains('salp-editor-panel-host') ? 500 : 300, 200)
    })
  const capture = OBSERVE!.diagnostics.capture()
  const native = createJsonVisualModel({
    documentKey: 'owned-json',
    filePath: 'BP/entities/entity.jsonc',
    current: () => true,
    initial: {
      source,
      value: { mode: 'all', settings: { count: 1 } },
      syntaxError: null,
      readOnly: false,
      connection: { ready: Promise.resolve() } as never,
      uri: 'file:///owned-json.jsonc'
    },
    transform: async () => false,
    persist: () => {},
    openSource: () => {},
    codeOptions: language => ({ modelValue: '', language })
  })
  const view = render(() => <JsonVisualEditor model={native.model} />)
  try {
    await waitFor(() => {
      flush()
      expect(view.getByRole('tab', { name: 'Outline' })).toBeTruthy()
      expect(view.getByRole('button', { name: /^Transformers/ })).toHaveProperty(
        'ariaExpanded',
        'false'
      )
    })
    fireEvent.click(view.getByRole('button', { name: /^Transformers/ }))
    flush()
    expect(view.getByRole('button', { name: 'Top-level comment' })).toHaveProperty(
      'ariaExpanded',
      'false'
    )
    fireEvent.click(view.getByRole('button', { name: 'Top-level comment' }))
    flush()
    expect(view.getByLabelText('Top-level comment body')).toHaveProperty(
      'value',
      ' @omit mode="all" '
    )
    fireEvent.click(view.getByRole('tab', { name: 'Outline' }))
    flush()
    const outline = view.getByRole('tree', { name: 'Document outline' })
    await settled()
    outline.focus()
    await settled()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    await settled()
    await waitFor(() => expect(native.model.getSnapshot().focus).toBe('/settings'))
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|NO_OWNER/.test(event.code)
      )
    ).toEqual([])
  } finally {
    view.unmount()
    native.dispose()
    capture.stop()
    rectangles.mockRestore()
  }
})
