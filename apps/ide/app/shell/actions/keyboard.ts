type KeyboardShortcutEvent = Pick<
  KeyboardEvent,
  'key' | 'code' | 'altKey' | 'ctrlKey' | 'shiftKey' | 'metaKey'
> & {
  getModifierState?: (keyArg: string) => boolean
}

type NormalizedKeyboardShortcut = {
  key: string
  alt: boolean
  changed: boolean
}

const KEYBOARD_CODE_KEYS: Record<string, string> = {
  Space: ' ',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Comma: ',',
  Period: '.',
  Slash: '/'
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const platform = navigator.platform || navigator.userAgent
  // Asked for every key, of the same string.
  if (platform !== knownPlatform) {
    knownPlatform = platform
    isKnownMac = /Mac|iPhone|iPad|iPod/.test(platform)
  }
  return isKnownMac
}

let knownPlatform = ''
let isKnownMac = false

/** Native controls own their keyboard behavior instead of app shortcuts. */
export function isInputTag(tagName: string): boolean {
  const normalized = tagName.toUpperCase()
  return normalized === 'INPUT' || normalized === 'TEXTAREA' || normalized === 'SELECT'
}

/** Composite controls expose standard ARIA roles alongside native inputs. */
export function isUiInputRole(role: string | null): boolean {
  return role === 'combobox' || role === 'spinbutton' || role === 'listbox'
}

/**
 * Whether a key press belongs to the editor group that shows `root`. Without a focused element, the
 * focused group gets it.
 */
export function isKeyForEditorGroup(event: KeyboardEvent, root: Element | undefined): boolean {
  const group = root?.closest<HTMLElement>('[data-salp-editor-group]')
  if (!group) return true
  const { target } = event
  return target instanceof Element && target !== document.body
    ? group.contains(target)
    : group.dataset.focused !== undefined
}

/** Includes the code editor, which has a field of its own for the keyboard while the GPU draws it. */
export function isContentEditableTarget(target: EventTarget | null): boolean {
  return (
    typeof HTMLElement !== 'undefined' &&
    target instanceof HTMLElement &&
    (target.isContentEditable || !!target.closest('.pegea-input'))
  )
}

/**
 * Return true for native form controls and composite form-control wrappers.
 * Contenteditable editors are intentionally excluded so their own keymaps
 * continue to receive application shortcuts.
 */
export function isUiInputTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false
  if (isContentEditableTarget(target)) return false
  // The code editor edits text by itself, so shortcuts of editors apply to it.
  if (target.closest('.pegea')) return false

  let element: Element | null = target
  while (element) {
    if (isInputTag(element.tagName) || isUiInputRole(element.getAttribute('role'))) {
      return true
    }
    element = element.parentElement
  }
  return false
}

/** Select the text of a focused native text control, or consume another UI input. */
export function selectAllUiInput(target: EventTarget | null): boolean {
  if (!isUiInputTarget(target)) return false
  if (typeof Element === 'undefined' || !(target instanceof Element)) return true

  const control = target.closest('input, textarea') as HTMLInputElement | HTMLTextAreaElement | null
  if (control && typeof control.select === 'function') {
    try {
      control.select()
    } catch {
      // Some input types expose select() but reject programmatic selection.
    }
  }
  return true
}

export function keyFromKeyboardCode(code: string): string | undefined {
  if (code.length === 4 && code.startsWith('Key')) return code[3]!.toLowerCase()
  if (code.length === 6 && code.startsWith('Digit')) return code[5]
  return KEYBOARD_CODE_KEYS[code]
}

export function hasAltModifier(event: KeyboardShortcutEvent): boolean {
  return event.altKey || event.getModifierState?.('Alt') === true
}

function isSingleNonAsciiCharacter(value: string): boolean {
  return [...value].length === 1 && [...value][0]!.codePointAt(0)! > 0x7f
}

/** Preserve the layout's letter. Only composed Option glyphs need a physical key. */
export function normalizeKeyboardShortcut(
  event: KeyboardShortcutEvent,
  mac = isMacPlatform(),
  inputData?: string | null
): NormalizedKeyboardShortcut {
  const explicitAlt = hasAltModifier(event)
  const altGr = !mac && event.ctrlKey && explicitAlt
  // Events that scripts send often lack it.
  const codeKey = event.code ? keyFromKeyboardCode(event.code) : undefined

  if (!codeKey || altGr || event.key.length !== 1) {
    return { key: event.key, alt: explicitAlt, changed: false }
  }

  // A non-ASCII key alone may just be a plain letter on the user's keyboard.
  const alt =
    explicitAlt ||
    (mac && !!inputData && inputData !== event.key && isSingleNonAsciiCharacter(inputData))
  if (!alt) return { key: event.key, alt, changed: false }
  const key = /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() : codeKey
  return { key, alt, changed: key !== event.key || !event.altKey }
}

/**
 * Create a normalized event view for matching shortcuts.
 *
 * KeyboardEvent properties are native accessors. A plain object created with
 * `Object.create(event)` invokes those accessors with the wrong receiver and
 * throws "Illegal invocation" in Chromium and Safari. A proxy keeps the
 * original event as the receiver while overriding only the logical shortcut
 * fields and making this internal probe unable to consume the native event.
 */
export function normalizedKeyboardEvent(
  event: KeyboardEvent,
  mac = isMacPlatform(),
  inputData?: string | null
): KeyboardEvent | null {
  const normalized = normalizeKeyboardShortcut(event, mac, inputData)
  if (!normalized.changed) return null

  const noop = () => {}
  return new Proxy(event, {
    get(target, property) {
      if (property === 'key') return normalized.key
      if (property === 'altKey') return normalized.alt
      if (property === 'preventDefault' || property === 'stopPropagation') return noop

      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

type BrowserEditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'

export type BrowserEditTarget = {
  element: HTMLElement
  canCopy: boolean
  canCut: boolean
  canPaste: boolean
}

/** Form text and generic rich text use the browser/native responder, not a studio. */
export function browserEditTarget(
  target: EventTarget | null = typeof document === 'undefined' ? null : document.activeElement
): BrowserEditTarget | null {
  if (
    typeof HTMLElement === 'undefined' ||
    !(target instanceof HTMLElement) ||
    target.closest('.pegea')
  )
    return null
  const control = target.closest('input, textarea') as HTMLInputElement | HTMLTextAreaElement | null
  if (control) {
    if (
      control.tagName === 'INPUT' &&
      /^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/i.test(control.type)
    )
      return null
    const selected =
      control.selectionStart !== null &&
      control.selectionEnd !== null &&
      control.selectionStart !== control.selectionEnd
    const writable = !control.disabled && !control.readOnly
    return { element: control, canCopy: selected, canCut: writable && selected, canPaste: writable }
  }
  if (!target.isContentEditable) return null
  const selected = Boolean(target.ownerDocument.getSelection()?.toString())
  return { element: target, canCopy: selected, canCut: selected, canPaste: true }
}

function selectionElement(node: Node | null): Element | null {
  if (!node) return null
  return node.nodeType === 1 ? (node as Element) : node.parentElement
}

/**
 * Selected form/UI text owns Copy, including that in the popups of the code editor.
 * The code editor copies its own text by itself.
 */
export function browserCopyTarget(): Document | null {
  if (typeof document === 'undefined') return null
  const input = browserEditTarget()
  if (input) return input.canCopy ? input.element.ownerDocument : null
  const selection = document.getSelection()
  // `isCollapsed` and `toString()` wait for the layout, which every key and focus change would pay.
  if (
    !selection ||
    (selection.anchorNode === selection.focusNode &&
      selection.anchorOffset === selection.focusOffset) ||
    !isUiText(selection.anchorNode) ||
    !isUiText(selection.focusNode)
  )
    return null
  return selection.toString() ? document : null
}

function isUiText(node: Node | null) {
  const element = selectionElement(node)
  return !!element?.isConnected && !element.closest('.pegea-content')
}

/**
 * The focused code editor pastes through the native paste event.
 * Reading the clipboard from script makes WebKit show a Paste prompt instead.
 */
export function browserPasteTarget(): boolean {
  if (typeof document === 'undefined' || typeof HTMLElement === 'undefined') return false
  const input = browserEditTarget()
  if (input) return input.canPaste
  const active = document.activeElement
  return active instanceof HTMLElement && !!active.closest('.pegea-content')
}

/** Native-menu callbacks do not produce a DOM keydown; route their text action explicitly. */
export function runBrowserEditCommand(command: BrowserEditCommand): boolean {
  if (command === 'copy') {
    const document = browserCopyTarget()
    if (document) {
      try {
        document.execCommand('copy')
      } catch {
        /* Keep Copy owned by the selected UI text. */
      }
      return true
    }
  }
  const target = browserEditTarget()
  if (!target) return false
  if (command === 'selectAll' && selectAllUiInput(target.element)) return true
  try {
    target.element.ownerDocument.execCommand(command)
  } catch {
    /* Some browser clipboard operations require a native responder. */
  }
  // An unavailable clipboard operation still belongs to this input.
  return true
}
