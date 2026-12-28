import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isContentEditableTarget,
  isNativeInputTag,
  isUiInputRole,
  isUiInputTarget,
  keyFromKeyboardCode,
  normalizeKeyboardShortcut,
  selectAllUiInput
} from './keyboard'

class FakeElement extends EventTarget {
  readonly tagName: string
  readonly type: string | null
  readonly role: string | null
  readonly isContentEditable: boolean
  readonly isCodeEditor: boolean
  parentElement: FakeElement | null
  selected = false

  constructor(options: {
    tagName: string
    type?: string | null
    role?: string | null
    contentEditable?: boolean
    codeEditor?: boolean
    parent?: FakeElement | null
  }) {
    super()
    this.tagName = options.tagName.toUpperCase()
    this.type = options.type ?? null
    this.role = options.role ?? null
    this.isContentEditable = options.contentEditable ?? false
    this.isCodeEditor = options.codeEditor ?? false
    this.parentElement = options.parent ?? null
  }

  getAttribute(name: string) {
    return name === 'role' ? this.role : null
  }

  closest(selector: string): FakeElement | null {
    if (selector === '.salp-code' && this.isCodeEditor) return this
    if (selector === 'input, textarea' && (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA'))
      return this
    return this.parentElement?.closest(selector) ?? null
  }

  select() {
    this.selected = true
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('keyboard shortcut normalization', () => {
  it('classifies native input controls without excluding contenteditable', () => {
    expect(isNativeInputTag('INPUT')).toBe(true)
    expect(isNativeInputTag('TEXTAREA')).toBe(true)
    expect(isNativeInputTag('SELECT')).toBe(true)
    expect(isNativeInputTag('DIV')).toBe(false)
  })

  it('classifies composite control roles without treating contenteditable as a UI input', () => {
    expect(isUiInputRole('combobox')).toBe(true)
    expect(isUiInputRole('spinbutton')).toBe(true)
    expect(isUiInputRole('listbox')).toBe(true)
    expect(isUiInputRole('textbox')).toBe(false)
    expect(isContentEditableTarget(null)).toBe(false)
  })

  it('classifies native, composite, code editor, and contenteditable targets', () => {
    vi.stubGlobal('Element', FakeElement)
    vi.stubGlobal('HTMLElement', FakeElement)

    const input = new FakeElement({ tagName: 'input' })
    const numberInput = new FakeElement({ tagName: 'input', type: 'number' })
    const textarea = new FakeElement({ tagName: 'textarea' })
    const select = new FakeElement({ tagName: 'select' })
    const comboboxInput = new FakeElement({
      tagName: 'input',
      parent: new FakeElement({ tagName: 'button', role: 'combobox' })
    })
    const contenteditable = new FakeElement({ tagName: 'div', contentEditable: true })
    const codeEditorInput = new FakeElement({
      tagName: 'textarea',
      parent: new FakeElement({ tagName: 'div', codeEditor: true })
    })

    expect(isUiInputTarget(input)).toBe(true)
    expect(isUiInputTarget(numberInput)).toBe(true)
    expect(isUiInputTarget(textarea)).toBe(true)
    expect(isUiInputTarget(select)).toBe(true)
    expect(isUiInputTarget(comboboxInput)).toBe(true)
    expect(isUiInputTarget(contenteditable)).toBe(false)
    expect(isContentEditableTarget(contenteditable)).toBe(true)
    expect(isUiInputTarget(codeEditorInput)).toBe(false)
  })

  it('selects editable text inside composites but consumes non-text controls', () => {
    vi.stubGlobal('Element', FakeElement)
    vi.stubGlobal('HTMLElement', FakeElement)

    const input = new FakeElement({ tagName: 'input' })
    const numberInput = new FakeElement({ tagName: 'input', type: 'number' })
    const textarea = new FakeElement({ tagName: 'textarea' })
    const select = new FakeElement({ tagName: 'select' })
    const comboboxInput = new FakeElement({
      tagName: 'input',
      parent: new FakeElement({ tagName: 'button', role: 'combobox' })
    })
    const listboxInput = new FakeElement({
      tagName: 'input',
      parent: new FakeElement({ tagName: 'div', role: 'listbox' })
    })

    expect(selectAllUiInput(input)).toBe(true)
    expect(input.selected).toBe(true)
    expect(selectAllUiInput(numberInput)).toBe(true)
    expect(numberInput.selected).toBe(true)
    expect(selectAllUiInput(textarea)).toBe(true)
    expect(textarea.selected).toBe(true)
    expect(selectAllUiInput(select)).toBe(true)
    expect(selectAllUiInput(comboboxInput)).toBe(true)
    expect(comboboxInput.selected).toBe(true)
    expect(selectAllUiInput(listboxInput)).toBe(true)
    expect(listboxInput.selected).toBe(true)
  })

  it('normalizes explicit Alt characters through the physical code', () => {
    expect(
      normalizeKeyboardShortcut(
        {
          key: 'ƒ',
          code: 'KeyF',
          altKey: true,
          ctrlKey: false,
          shiftKey: false,
          metaKey: false
        },
        true
      )
    ).toEqual({ key: 'f', alt: true, changed: true })
  })

  it.each([
    ['è', 'Digit7'],
    ['é', 'Digit2'],
    ['ö', 'Semicolon'],
    ['ä', 'Quote'],
    ['ü', 'BracketLeft'],
    ['å', 'KeyA'],
    ['¿', 'Slash']
  ])('keeps plain %s as text on macOS', (key, code) => {
    const event = { key, code, altKey: false, ctrlKey: false, shiftKey: false, metaKey: false }
    expect(normalizeKeyboardShortcut(event, true)).toEqual({ key, alt: false, changed: false })
    expect(normalizeKeyboardShortcut(event, true, key)).toEqual({ key, alt: false, changed: false })
  })

  it('honors explicit Option from the modifier state', () => {
    const event = {
      key: 'å',
      code: 'KeyA',
      altKey: false,
      ctrlKey: false,
      shiftKey: false,
      metaKey: false,
      getModifierState: (key: string) => key === 'Alt'
    }
    expect(normalizeKeyboardShortcut(event, true)).toEqual({ key: 'a', alt: true, changed: true })
  })

  it('uses beforeinput data when keydown only reports the physical key', () => {
    expect(
      normalizeKeyboardShortcut(
        {
          key: 'f',
          code: 'KeyF',
          altKey: false,
          ctrlKey: false,
          shiftKey: true,
          metaKey: false
        },
        true,
        'Ï'
      )
    ).toEqual({ key: 'f', alt: true, changed: true })

    expect(
      normalizeKeyboardShortcut(
        {
          key: 'f',
          code: 'KeyF',
          altKey: false,
          ctrlKey: false,
          shiftKey: true,
          metaKey: false
        },
        true,
        'F'
      )
    ).toEqual({ key: 'f', alt: false, changed: false })
  })

  it('preserves ordinary text, unknown codes, and Shift-only input', () => {
    expect(
      normalizeKeyboardShortcut(
        {
          key: 'F',
          code: 'KeyF',
          altKey: false,
          ctrlKey: false,
          shiftKey: true,
          metaKey: false
        },
        true
      )
    ).toEqual({ key: 'F', alt: false, changed: false })

    expect(
      normalizeKeyboardShortcut(
        {
          key: 'é',
          code: 'KeyE',
          altKey: false,
          ctrlKey: false,
          shiftKey: false,
          metaKey: false
        },
        false
      )
    ).toEqual({ key: 'é', alt: false, changed: false })

    expect(
      normalizeKeyboardShortcut(
        {
          key: '☃',
          code: 'Unknown',
          altKey: false,
          ctrlKey: false,
          shiftKey: false,
          metaKey: false
        },
        true
      )
    ).toEqual({ key: '☃', alt: false, changed: false })
  })

  it('preserves AltGr input off macOS', () => {
    expect(
      normalizeKeyboardShortcut(
        {
          key: '€',
          code: 'Digit5',
          altKey: true,
          ctrlKey: true,
          shiftKey: false,
          metaKey: false
        },
        false
      )
    ).toEqual({ key: '€', alt: true, changed: false })
  })

  it('maps printable physical keyboard codes', () => {
    expect(keyFromKeyboardCode('KeyF')).toBe('f')
    expect(keyFromKeyboardCode('Digit1')).toBe('1')
    expect(keyFromKeyboardCode('BracketLeft')).toBe('[')
    expect(keyFromKeyboardCode('F1')).toBeUndefined()
  })
})
