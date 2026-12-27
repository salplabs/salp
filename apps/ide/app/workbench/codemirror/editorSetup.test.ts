import { EditorSelection, EditorState } from '@codemirror/state'
import { EditorView, keymap, type KeyBinding } from '@codemirror/view'
import { describe, expect, it } from 'vitest'
import {
  clearPendingNormalizedKeydown,
  handleNormalizedKeydown,
  preservesSelectionOnSecondaryButton,
  runNormalizedBeforeinput,
  salpEditorSetup
} from './editorSetup'
import { salpFormatKeymap, salpFormattingEnabled } from '../lsp/lspFormatting'

describe('CodeMirror mouse selection behavior', () => {
  it('preserves a non-empty selection for secondary-button paste', () => {
    expect(preservesSelectionOnSecondaryButton(2, [{ empty: false }])).toBe(true)
    expect(preservesSelectionOnSecondaryButton(2, [{ empty: true }])).toBe(false)
    expect(preservesSelectionOnSecondaryButton(0, [{ empty: false }])).toBe(false)
  })

  it('uses Alt-click to add a cursor like Monaco and VS Code', () => {
    const state = EditorState.create({ extensions: [salpEditorSetup()] })
    const addsSelection = state.facet(EditorView.clickAddsSelectionRange)
    expect(addsSelection.some(test => test({ button: 0, altKey: true } as MouseEvent))).toBe(true)
    expect(addsSelection.some(test => test({ button: 0, altKey: false } as MouseEvent))).toBe(false)
  })
})

describe('CodeMirror keyboard normalization', () => {
  function viewWithKeymap(bindings: readonly KeyBinding[]): EditorView {
    return {
      state: EditorState.create({ extensions: [keymap.of(bindings)] }),
      plugin: () => null
    } as unknown as EditorView
  }

  function composedOptionEvent(preventDefault = () => {}) {
    return {
      key: 'Ï',
      code: 'KeyF',
      altKey: true,
      ctrlKey: false,
      shiftKey: true,
      metaKey: false,
      preventDefault
    } as unknown as KeyboardEvent
  }

  function nativeStyleComposedOptionEvent(preventDefault = () => {}) {
    const event: Record<PropertyKey, unknown> = Object.create({
      get key() {
        if (this !== event) throw new TypeError('Illegal invocation')
        return 'Ï'
      }
    })
    Object.assign(event, {
      code: 'KeyF',
      altKey: true,
      ctrlKey: false,
      shiftKey: true,
      metaKey: false,
      preventDefault
    })
    return event as unknown as KeyboardEvent
  }

  function physicalKeyEvent(preventDefault = () => {}) {
    return {
      key: 'f',
      code: 'KeyF',
      altKey: false,
      ctrlKey: false,
      shiftKey: true,
      metaKey: false,
      preventDefault
    } as unknown as KeyboardEvent
  }

  function composedBeforeinput(data: string, preventDefault = () => {}) {
    return {
      inputType: 'insertText',
      data,
      isComposing: false,
      preventDefault
    } as unknown as InputEvent
  }

  it('supports native keyboard accessors when normalizing a composed event', () => {
    let ran = false
    let prevented = false
    const view = viewWithKeymap([
      {
        key: 'Shift-Alt-f',
        run: () => {
          ran = true
          return true
        }
      }
    ])

    expect(
      handleNormalizedKeydown(
        view,
        nativeStyleComposedOptionEvent(() => {
          prevented = true
        }),
        true
      )
    ).toBe(true)
    expect(ran).toBe(true)
    expect(prevented).toBe(true)
  })

  it('routes a composed character to the regular formatter binding', () => {
    const view = {
      state: EditorState.create({
        extensions: [salpFormattingEnabled.of(true), keymap.of(salpFormatKeymap)]
      }),
      plugin: () => null
    } as unknown as EditorView

    expect(handleNormalizedKeydown(view, composedOptionEvent(), true)).toBe(true)
  })

  it.each(['f', 'F'])('routes %s plus beforeinput data to formatting', key => {
    const view = {
      state: EditorState.create({
        doc: '{}',
        selection: EditorSelection.range(0, 1),
        extensions: [salpFormattingEnabled.of(true), keymap.of(salpFormatKeymap)]
      }),
      plugin: () => null
    } as unknown as EditorView
    let prevented = false

    expect(
      handleNormalizedKeydown(view, { ...physicalKeyEvent(), key } as KeyboardEvent, true)
    ).toBe(false)
    expect(
      runNormalizedBeforeinput(
        view,
        composedBeforeinput('Ï', () => {
          prevented = true
        }),
        true
      )
    ).toBe(true)
    expect(prevented).toBe(true)
    expect(view.state.selection.main.from).toBe(0)
    expect(view.state.selection.main.to).toBe(1)
  })

  it('only prevents an unmodified event when a normalized keymap handles it', () => {
    let prevented = false
    const view = viewWithKeymap([
      {
        key: 'Shift-Alt-a',
        run: () => true
      }
    ])

    const event = composedOptionEvent(() => {
      prevented = true
    })
    expect(handleNormalizedKeydown(view, event, true)).toBe(false)
    expect(prevented).toBe(false)
  })

  it('leaves unhandled input insertable and clears stale pending keys', () => {
    let prevented = false
    const view = viewWithKeymap([
      {
        key: 'Shift-Alt-a',
        run: () => true
      }
    ])

    expect(handleNormalizedKeydown(view, physicalKeyEvent(), true)).toBe(false)
    clearPendingNormalizedKeydown(view)
    expect(
      runNormalizedBeforeinput(
        view,
        composedBeforeinput('Ï', () => {
          prevented = true
        }),
        true
      )
    ).toBe(false)
    expect(prevented).toBe(false)
  })
})
