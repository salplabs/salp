// @vitest-environment jsdom
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setKeybindOverride } from '~/utils/actions'
import { createKeybindChords } from '~/utils/keybindChords'
import { activeEditorKeybinds, configurableEditorCommands, editorKeymap } from './editorKeymap'
import { salpEditorSetup } from './editorSetup'
import { salpInsertNewlineAndIndent } from './indent'
import { languageExtension } from './languageSupport'
import type { EditorLanguage } from './editorLanguage'
import { editorKeybindTargets } from './editorKeymapMetadata'

type Press = KeyboardEventInit & { keyCode?: number }

/** A full Salp editor that receives keys through the DOM, the way a browser delivers them. */
function mountEditor(doc: string, language: EditorLanguage = 'jsonc') {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc, extensions: [salpEditorSetup(), languageExtension(language)] })
  })
  const press = (init: Press) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    // Browsers report the physical key's code, which CodeMirror uses for its fallbacks.
    if (init.keyCode) Object.defineProperty(event, 'keyCode', { value: init.keyCode })
    view.contentDOM.dispatchEvent(event)
    const result = view.state.doc.toString()
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: doc } })
    return result
  }
  return { view, press }
}

const ctrl = (key: string, code: string, keyCode: number, extra: Press = {}): Press => ({
  key,
  code,
  keyCode,
  ctrlKey: true,
  ...extra
})
const slash = ctrl('/', 'Slash', 191)
/** `#` has its own key on German layouts, where `/` needs Shift+7. */
const hash = ctrl('#', 'Backslash', 191)
const shiftSevenSlash = ctrl('/', 'Digit7', 55, { shiftKey: true })

afterEach(() => {
  for (const command of configurableEditorCommands) setKeybindOverride(command.id, null)
  document.body.replaceChildren()
})

describe('editorKeymap', () => {
  it('includes core Monaco bindings', () => {
    const keys = editorKeymap.flatMap(binding =>
      [binding.key, binding.mac, binding.win, binding.linux].filter(
        (value): value is string => typeof value === 'string'
      )
    )
    expect(keys).toContain('Ctrl-g')
    expect(keys).toContain('Ctrl-Alt-ArrowUp')
    expect(keys).toContain('Cmd-Alt-ArrowUp')
    expect(keys).toContain('Mod-h')
    expect(keys).toContain('Shift-F8')
  })

  it('leaves completion keys to the shared completion extension', () => {
    const enterBindings = editorKeymap.filter(binding => binding.key === 'Enter')
    const tabBindings = editorKeymap.filter(binding => binding.key === 'Tab')
    expect(enterBindings).toHaveLength(1)
    expect(enterBindings[0]?.run).toBe(salpInsertNewlineAndIndent)
    expect(tabBindings).toHaveLength(1)
    expect(editorKeymap.some(binding => binding.key === 'Ctrl-Space')).toBe(false)
  })

  it('keeps the layout alias for toggle comment until the user records shortcuts', () => {
    const toggle = configurableEditorCommands.find(
      command => command.id === 'editor.toggleComment'
    )!
    expect(activeEditorKeybinds(toggle)).toEqual([
      { key: '/', primary: true },
      { key: '#', primary: true }
    ])
    setKeybindOverride(toggle.id, [{ key: 'j', primary: true }])
    expect(activeEditorKeybinds(toggle)).toEqual([{ key: 'j', primary: true }])
  })
})

describe('toggle line comment', () => {
  it('comments JSON with the default shortcut and its layout alias', () => {
    const { press } = mountEditor('{"a": 1}')
    expect(press(slash)).toBe('// {"a": 1}')
    expect(press(hash)).toBe('// {"a": 1}')
  })

  it('comments mcfunction lines with #', () => {
    const { press } = mountEditor('say hi', 'mcfunction')
    expect(press(slash)).toBe('# say hi')
  })

  it('retires the default and alias once the user records a shortcut', () => {
    const { press } = mountEditor('{"a": 1}')
    setKeybindOverride('editor.toggleComment', [{ key: 'j', primary: true }])
    expect(press(ctrl('j', 'KeyJ', 74))).toBe('// {"a": 1}')
    expect(press(slash)).toBe('{"a": 1}')
    expect(press(hash)).toBe('{"a": 1}')
  })

  it('runs every recorded shortcut, including a symbol that needs Shift', () => {
    const { press } = mountEditor('{"a": 1}')
    setKeybindOverride('editor.toggleComment', [
      { key: '/', primary: true, shift: true },
      { key: 'j', primary: true, alt: true }
    ])
    expect(press(shiftSevenSlash)).toBe('// {"a": 1}')
    expect(press(ctrl('j', 'KeyJ', 74, { altKey: true }))).toBe('// {"a": 1}')
    expect(press(slash)).toBe('{"a": 1}')
  })

  it('does nothing once unbound', () => {
    const { press } = mountEditor('{"a": 1}')
    setKeybindOverride('editor.toggleComment', [])
    expect(press(slash)).toBe('{"a": 1}')
    expect(press(hash)).toBe('{"a": 1}')
  })

  it('works with Cmd+# on macOS', async () => {
    vi.resetModules()
    const platform = Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform')!
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true })
    try {
      const { EditorState: MacState } = await import('@codemirror/state')
      const { EditorView: MacView } = await import('@codemirror/view')
      const { salpEditorSetup: macSetup } = await import('./editorSetup')
      const { jsonc } = await import('./languageSupport')
      const view = new MacView({
        parent: document.body,
        state: MacState.create({ doc: 'x', extensions: [macSetup(), jsonc()] })
      })
      const event = new KeyboardEvent('keydown', {
        key: '#',
        code: 'Backslash',
        metaKey: true,
        bubbles: true,
        cancelable: true
      })
      view.contentDOM.dispatchEvent(event)
      expect(view.state.doc.toString()).toBe('// x')
      view.destroy()
    } finally {
      Object.defineProperty(navigator, 'platform', platform)
      vi.resetModules()
    }
  })
})

describe('editor chords', () => {
  it('run through the chord tracker and never type or trigger their second stroke', () => {
    const { press } = mountEditor('"a"')
    const stop = createKeybindChords(editorKeybindTargets).listen()
    const modK = ctrl('k', 'KeyK', 75)
    try {
      press(modK)
      expect(press(ctrl('c', 'KeyC', 67))).toBe('// "a"')
      setKeybindOverride('editor.deleteLine', [
        { key: 'k', primary: true, second: { key: 'Enter' } }
      ])
      press(modK)
      expect(press({ key: 'Enter', code: 'Enter', keyCode: 13 })).toBe('')
      press(modK)
      expect(press({ key: 'Tab', code: 'Tab', keyCode: 9 })).toBe('"a"')
    } finally {
      stop()
    }
  })
})

describe('recorded editor shortcuts', () => {
  it('apply to open editors and restore the default on reset', () => {
    const { press } = mountEditor('a')
    const f9 = { key: 'F9', ctrlKey: true }
    expect(press(f9)).toBe('a')
    setKeybindOverride('editor.deleteLine', [{ key: 'F9', primary: true }])
    expect(press(f9)).toBe('')
    expect(press(ctrl('K', 'KeyK', 75, { shiftKey: true }))).toBe('a')
    setKeybindOverride('editor.deleteLine', null)
    expect(press(f9)).toBe('a')
    expect(press(ctrl('K', 'KeyK', 75, { shiftKey: true }))).toBe('')
  })

  it('win over a built-in chord on the same keys', () => {
    // CodeMirror binds Mod-Enter to insert a blank line.
    const { press } = mountEditor('a')
    setKeybindOverride('editor.deleteLine', [{ key: 'Enter', primary: true }])
    expect(press({ key: 'Enter', code: 'Enter', keyCode: 13, ctrlKey: true })).toBe('')
  })
})
