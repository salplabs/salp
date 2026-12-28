import {
  deleteBackward,
  deleteTo,
  indentSelection,
  insertNewline,
  insertText,
  lineEndFrom,
  lineStartFrom,
  moveByCharacter,
  moveByWord,
  moveSelection,
  replaceSelections,
  selectAll,
  simplifySelection,
  typeText,
  wordAt
} from '../model/commands'
import {
  createSelection,
  isCaret,
  mainRange,
  rangeFrom,
  rangeTo,
  singleSelection,
  type SelectionRange
} from '../model/selection'
import type { EditorView } from './editorView'
import { moveByRows } from './movement'
import type { Row } from './row'

/** Larger copies would not fit a string in every browser. */
const LARGEST_COPY = 1 << 28

const isMac = /Mac|iP(hone|ad|od)/.test(navigator.platform)

export interface InputHandler {
  readonly focused: boolean
  /** Whether an IME or keyboard suggestion is editing a row by itself. */
  readonly composing: boolean
  /** The text that the IME is still changing, which has to be underlined. */
  readonly composed: { readonly from: number; readonly to: number } | undefined
  setReadOnly(readOnly: boolean): void
  /** Moves the browser's selection to the model's. */
  syncSelection(): void
  dispose(): void
}

/**
 * Turns browser events into model edits. The browser never edits rows by itself, except while an
 * IME composes text; then the edited row is read back.
 */
export function attachInput(view: EditorView): InputHandler {
  const { model, content } = view
  const abort = new AbortController()
  let focused = false
  let composing = false
  let composed: { from: number; to: number } | undefined
  let readOnly = view.options.readOnly ?? false
  let goals: readonly number[] | undefined
  /** The browser selection that this handler set last, to recognize its own change events. */
  const written = {
    anchor: null as Node | null,
    anchorOffset: 0,
    head: null as Node | null,
    headOffset: 0
  }

  // Rejecting formatting is up to the browser where it can.
  content.contentEditable = 'true'
  content.setAttribute('contenteditable', 'plaintext-only')
  if (!content.isContentEditable) content.contentEditable = 'true'
  content.spellcheck = false
  content.setAttribute('autocapitalize', 'off')
  content.setAttribute('autocorrect', 'off')
  content.setAttribute('translate', 'no')
  content.setAttribute('role', 'textbox')
  content.setAttribute('aria-multiline', 'true')

  const on = <K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void
  ) => content.addEventListener(type, listener as EventListener, { signal: abort.signal })

  /** Runs a command and shows the caret afterwards. */
  const run = (command: () => void) => {
    goals = undefined
    command()
    view.reveal()
  }

  const vertically = (lines: number, extend: boolean) => {
    const next = moveByRows(view, lines, extend, goals)
    run(() => {})
    goals = next
  }

  const keyCommand = (event: KeyboardEvent): (() => void) | undefined => {
    const { key, shiftKey: extend, altKey, ctrlKey, metaKey } = event
    const { text } = model
    const command = isMac ? metaKey : ctrlKey
    if (readOnly && /^(Backspace|Delete|Enter|Tab)$/.test(key)) return undefined
    const word = isMac ? altKey : ctrlKey
    const backwards = key === 'ArrowLeft' || key === 'Backspace'
    const direction = backwards ? -1 : 1
    switch (key) {
      case 'ArrowLeft':
      case 'ArrowRight':
        if (isMac && metaKey)
          return () =>
            moveSelection(model, extend, ({ head }) =>
              backwards ? lineStartFrom(text, head) : lineEndFrom(text, head)
            )
        if (word)
          return () => moveSelection(model, extend, r => moveByWord(text, r.head, direction))
        return () =>
          moveSelection(model, extend, range =>
            extend || isCaret(range)
              ? moveByCharacter(text, range.head, direction)
              : backwards
                ? rangeFrom(range)
                : rangeTo(range)
          )
      case 'Home':
      case 'End':
        return () =>
          moveSelection(model, extend, ({ head }) =>
            command
              ? key === 'Home'
                ? 0
                : text.length
              : key === 'Home'
                ? lineStartFrom(text, head)
                : lineEndFrom(text, head)
          )
      case 'Backspace':
      case 'Delete':
        if (isMac && metaKey)
          return () =>
            deleteTo(model, head =>
              backwards ? text.lineStart(text.lineAt(head)) : lineEndFrom(text, head)
            )
        if (word) return () => deleteTo(model, head => moveByWord(text, head, direction))
        return backwards
          ? () => deleteBackward(model)
          : () => deleteTo(model, head => moveByCharacter(text, head, 1))
      case 'Enter':
        return () => insertNewline(model, view.indentUnit)
      case 'Tab':
        return ctrlKey || altKey || metaKey
          ? undefined
          : () => indentSelection(model, view.indentUnit, extend)
    }
    if (!command || altKey) return undefined
    switch (key.toLowerCase()) {
      case 'a':
        return () => selectAll(model)
      case 'z':
        return readOnly ? undefined : () => (extend ? model.redo() : model.undo())
      case 'y':
        return isMac || readOnly ? undefined : () => model.redo()
    }
    return undefined
  }

  on('keydown', event => {
    // 229 is a key that an IME or an on-screen keyboard handles.
    if (event.isComposing || event.keyCode === 229) return
    for (let index = view.keyHandlers.length - 1; index >= 0; index--)
      if (view.keyHandlers[index]!(event)) return event.preventDefault()
    const { key, shiftKey: extend } = event
    const wholeDocument = isMac && event.metaKey
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      if (event.altKey || (event.ctrlKey && !isMac)) return
      const sign = key === 'ArrowUp' ? -1 : 1
      if (wholeDocument)
        run(() => moveSelection(model, extend, () => (sign < 0 ? 0 : model.text.length)))
      else vertically(sign, extend)
    } else if (key === 'PageUp' || key === 'PageDown')
      vertically(key === 'PageUp' ? -view.pageLines : view.pageLines, extend)
    else if (key === 'Escape') {
      if (!simplifySelection(model)) return
    } else {
      const command = keyCommand(event)
      if (!command) return
      run(command)
    }
    event.preventDefault()
  })

  /** The text the browser wants to replace, when that is not the selection. */
  const targetOf = (event: InputEvent): SelectionRange | undefined => {
    const [range] = event.getTargetRanges()
    if (!range || model.selection.ranges.length > 1) return undefined
    const anchor = view.positionFromDom(range.startContainer, range.startOffset)
    const head = view.positionFromDom(range.endContainer, range.endOffset)
    if (anchor === null || head === null) return undefined
    const main = mainRange(model.selection)
    return anchor === rangeFrom(main) && head === rangeTo(main) ? undefined : { anchor, head }
  }

  on('beforeinput', event => {
    const { inputType } = event
    if (
      composing ||
      event.isComposing ||
      inputType === 'insertCompositionText' ||
      !event.cancelable
    )
      return
    event.preventDefault()
    if (readOnly) return
    view.flush()
    const target = targetOf(event)
    const data = event.data ?? event.dataTransfer?.getData('text/plain')
    if (inputType === 'insertParagraph' || inputType === 'insertLineBreak')
      run(() => insertNewline(model, view.indentUnit))
    else if (inputType.startsWith('insert') && data) {
      const insert = data.replace(/\r\n?/g, '\n')
      run(() => {
        // Replaces a letter with its accented form, or a word with a suggestion.
        if (target && !isCaret(target))
          replaceSelections(model, () => ({ from: rangeFrom(target), to: rangeTo(target), insert }))
        else if (inputType !== 'insertText') insertText(model, insert)
        else if (!view.textHandlers.some(handle => handle(insert))) typeText(model, insert)
      })
      if (inputType === 'insertText') view.onTyped?.(insert)
    } else if (inputType.startsWith('delete')) {
      const direction = inputType.endsWith('Forward') ? 1 : -1
      run(() => {
        const main = mainRange(model.selection)
        if (target && !isCaret(target) && isCaret(main))
          replaceSelections(
            model,
            () => ({ from: rangeFrom(target), to: rangeTo(target), insert: '' }),
            'delete'
          )
        else if (direction < 0) deleteBackward(model)
        else deleteTo(model, head => moveByCharacter(model.text, head, 1))
      })
    } else if (inputType === 'historyUndo') run(() => model.undo())
    else if (inputType === 'historyRedo') run(() => model.redo())
  })

  /** Takes over what the browser changed in the row that holds its caret. */
  const readBack = (): Row | undefined => {
    const selection = getSelection()
    const row = view.rowContaining(selection?.focusNode ?? null)
    if (!selection?.focusNode || !row) return undefined
    const edited = row.element.textContent
    const { text: old } = row
    if (edited !== old) {
      const shorter = Math.min(edited.length, old.length)
      let start = 0
      while (start < shorter && edited[start] === old[start]) start++
      let end = 0
      while (end < shorter - start && edited.at(-1 - end) === old.at(-1 - end)) end++
      const from = model.text.lineStart(row.line) + row.start
      // The row already shows this text, so only its description changes.
      row.setText(edited)
      const caret = view.positionFromDom(selection.focusNode, selection.focusOffset)
      const isAccepted = model.edit({
        changes: [
          {
            from: from + start,
            to: from + old.length - end,
            insert: model.text.create(edited.slice(start, edited.length - end))
          }
        ],
        selection: singleSelection(caret ?? from + edited.length - end),
        group: 'type'
      })
      if (!isAccepted) row.stale = true
      else if (end + start < edited.length) view.onTyped?.(edited.slice(start, edited.length - end))
    }
    if (composed) composed = { from: composed.from, to: mainRange(model.selection).head }
    view.reveal()
    return row
  }

  on('input', () => {
    goals = undefined
    const row = readBack()
    if (!composing) view.repairRows(row)
  })
  on('compositionstart', () => {
    goals = undefined
    const start = rangeFrom(mainRange(model.selection))
    composed = { from: start, to: start }
    // Composition edits a single place in a single row.
    const main = mainRange(model.selection)
    if (model.selection.ranges.length > 1) model.select({ ranges: [main], main: 0 })
    if (model.text.lineAt(main.anchor) !== model.text.lineAt(main.head))
      replaceSelections(model, () => ({ insert: '' }))
    view.flush()
    composing = true
  })
  on('compositionend', () => {
    const row = readBack()
    composing = false
    composed = undefined
    view.repairRows(row)
  })

  const setFocused = (value: boolean) => {
    focused = value
    view.dom.classList.toggle('salp-code-focused', value)
    view.requestRender()
  }
  on('focus', () => {
    setFocused(true)
    view.flush()
    if (!view.nativeSelection) syncSelection()
  })
  on('blur', () => {
    composing = false
    composed = undefined
    setFocused(false)
  })

  const syncSelection = () => {
    if (!focused || composing) return
    const { anchor, head } = mainRange(model.selection)
    const headNode = view.domNode(head)
    const headOffset = view.domOffset
    const anchorNode = anchor === head ? headNode : view.domNode(anchor)
    const anchorOffset = anchor === head ? headOffset : view.domOffset
    const selection = getSelection()
    if (!anchorNode || !headNode || !selection) return
    written.anchor = anchorNode
    written.anchorOffset = anchorOffset
    written.head = headNode
    written.headOffset = headOffset
    if (
      selection.anchorNode !== anchorNode ||
      selection.anchorOffset !== anchorOffset ||
      selection.focusNode !== headNode ||
      selection.focusOffset !== headOffset
    )
      selection.setBaseAndExtent(anchorNode, anchorOffset, headNode, headOffset)
  }

  // Touch handles, screen readers and the browser's menu move the selection by themselves.
  document.addEventListener(
    'selectionchange',
    () => {
      const selection = getSelection()
      if (!focused || composing || !selection?.anchorNode || !selection.focusNode) return
      if (
        written.anchor === selection.anchorNode &&
        written.anchorOffset === selection.anchorOffset &&
        written.head === selection.focusNode &&
        written.headOffset === selection.focusOffset
      )
        return
      const anchor = view.positionFromDom(selection.anchorNode, selection.anchorOffset)
      const head = view.positionFromDom(selection.focusNode, selection.focusOffset)
      goals = undefined
      if (selection.containsNode(content) || selection.anchorNode === content) {
        if (!selection.isCollapsed) selectAll(model)
      } else if (anchor !== null && head !== null) {
        if (anchor !== head && view.coversRendered(Math.min(anchor, head), Math.max(anchor, head)))
          selectAll(model)
        else model.select(singleSelection(anchor, head))
      }
    },
    { signal: abort.signal }
  )

  const copy = (event: ClipboardEvent, cut: boolean) => {
    event.preventDefault()
    const { text, selection } = model
    // Without a selection, copying takes the whole line.
    const parts = selection.ranges.map(range => {
      if (!isCaret(range)) return { from: rangeFrom(range), to: rangeTo(range), line: false }
      const { from, to } = text.line(text.lineAt(range.head))
      return { from, to: Math.min(to + 1, text.length), line: true }
    })
    if (parts.reduce((size, { from, to }) => size + to - from, 0) > LARGEST_COPY) return
    const copied = parts.map(({ from, to, line }) => {
      const part = text.slice(from, to)
      return line && !part.endsWith('\n') ? `${part}\n` : part
    })
    event.clipboardData?.setData(
      'text/plain',
      copied.reduce(
        (all, part) => (all && !all.endsWith('\n') ? `${all}\n${part}` : all + part),
        ''
      )
    )
    if (!cut || readOnly) return
    let index = 0
    run(() =>
      replaceSelections(model, () => {
        const { from, to } = parts[index++]!
        return { from, to, insert: '' }
      })
    )
  }
  on('copy', event => copy(event, false))
  on('cut', event => copy(event, true))
  on('paste', event => {
    event.preventDefault()
    const pasted = event.clipboardData?.getData('text/plain').replace(/\r\n?/g, '\n')
    if (pasted && !readOnly) run(() => insertText(model, pasted))
  })
  on('dragstart', event => event.preventDefault())

  attachMouse(view, abort.signal, () => (goals = undefined))

  return {
    get focused() {
      return focused
    },
    get composing() {
      return composing
    },
    get composed() {
      return composed
    },
    setReadOnly(value) {
      readOnly = value
    },
    syncSelection,
    dispose: () => abort.abort()
  }
}

/** Folds lines, or leaves the click to the application. Returns false to select as usual. */
function handleGutter(view: EditorView, event: MouseEvent): boolean {
  const part = view.gutterPartAt(event.clientX)
  if (!part || event.button !== 0) return false
  const line = view.model.text.lineAt(view.positionAt(event.clientX, event.clientY))
  if (view.onGutterClick?.(line, part, event)) return true
  return part === 'fold' && view.toggleFold(line)
}

/** Selects with the mouse. Touches are left to the browser. */
function attachMouse(view: EditorView, signal: AbortSignal, onSelect: () => void): void {
  const { model, canvas, dom } = view
  let pointerType = 'mouse'
  canvas.addEventListener('pointerdown', event => (pointerType = event.pointerType), { signal })

  /** The unit that a double or triple click selects and a drag then extends by. */
  const unitAt = (position: number, clicks: number): SelectionRange => {
    if (clicks === 1) return { anchor: position, head: position }
    if (clicks === 2) return wordAt(model.text, position)
    const { from, to } = model.text.line(model.text.lineAt(position))
    return { anchor: from, head: Math.min(to + 1, model.text.length) }
  }

  canvas.addEventListener(
    'mousedown',
    event => {
      if (pointerType === 'touch' || view.blockLayer.contains(event.target as Node)) return
      if (handleGutter(view, event)) return event.preventDefault()
      const position = view.positionAt(event.clientX, event.clientY)
      const { ranges } = model.selection
      const label = event.button === 0 && view.labelAt(event.clientX, event.clientY)
      if (label && label.label.onClick) {
        event.preventDefault()
        return label.label.onClick(label.position)
      }
      if (event.button !== 0) {
        const isSelected = ranges.some(r => rangeFrom(r) <= position && position <= rangeTo(r))
        if (event.button === 2 && !isSelected) model.select(singleSelection(position))
        return
      }
      event.preventDefault()
      onSelect()
      view.focus()
      const clicks = Math.min(event.detail, 3)
      const start = event.shiftKey
        ? { anchor: mainRange(model.selection).anchor, head: mainRange(model.selection).anchor }
        : unitAt(position, clicks)
      const kept = event.altKey ? ranges : []

      let pointer = event
      let frame = 0
      const extend = () => {
        const unit = unitAt(view.positionAt(pointer.clientX, pointer.clientY), clicks)
        const range =
          unit.anchor < start.anchor
            ? { anchor: start.head, head: unit.anchor }
            : { anchor: start.anchor, head: Math.max(unit.head, start.head) }
        model.select(createSelection([...kept, range], kept.length))
      }
      /** Keeps scrolling while the pointer is held outside the editor. */
      const scroll = () => {
        const box = dom.getBoundingClientRect()
        const beyond = (at: number, from: number, to: number) =>
          at < from ? at - from : at > to ? at - to : 0
        const down = beyond(pointer.clientY, box.top, box.bottom)
        const right = beyond(pointer.clientX, box.left, box.right)
        if (down || right) {
          dom.scrollBy(right / 2, down / 2)
          extend()
        }
        frame = requestAnimationFrame(scroll)
      }
      extend()
      frame = requestAnimationFrame(scroll)
      const drag = new AbortController()
      const until = { signal: drag.signal }
      const stop = () => {
        cancelAnimationFrame(frame)
        drag.abort()
      }
      signal.addEventListener('abort', stop, until)
      window.addEventListener('blur', stop, until)
      window.addEventListener('mouseup', stop, until)
      window.addEventListener(
        'mousemove',
        moved => {
          if (!moved.buttons) return stop()
          pointer = moved
          extend()
        },
        until
      )
    },
    { signal }
  )
}
