import { changesTo, mapPosition, type Changes } from '../model/changes'
import {
  deleteBackward,
  deleteTo,
  insertText,
  moveByCharacter,
  replaceSelections,
  selectAll,
  typeText,
  wordAt
} from '../model/commands'
import { copySelection, pasteText } from '../model/copy'
import { alignCloser, insertNewline } from '../model/newline'
import {
  createSelection,
  isCaret,
  mainRange,
  rangeFrom,
  rangeTo,
  singleSelection,
  type Selection,
  type SelectionRange
} from '../model/selection'
import type { EditorView } from './editorView'
import { InputField } from './inputField'
import { isMac, runKey } from './keymap'
import { LONGEST_WHOLE_LINE, type Row } from './row'
import { offsetAt } from '../text/columns'

export interface InputHandler {
  readonly focused: boolean
  /** What has the keyboard: the rows, or a small field while a surface draws them. */
  readonly element: HTMLElement
  /** Whether an IME or keyboard suggestion is editing a row by itself. */
  readonly composing: boolean
  /** The text that the IME is still changing, which has to be underlined. */
  readonly composed: { readonly from: number; readonly to: number } | undefined
  /** Tells whether a surface draws the rows from now on. */
  setDrawn(isDrawn: boolean): void
  setReadOnly(readOnly: boolean): void
  /** Has the menu that is about to open belong to the text. */
  offerMenu(event: MouseEvent): void
  /** Has a composition go on in the right place after a change of the document. */
  follow(changes: Changes): void
  /** Moves the browser's selection to the model's. */
  syncSelection(): void
  dispose(): void
}

const TEXTBOX = {
  autocapitalize: 'off',
  autocorrect: 'off',
  spellcheck: 'false',
  translate: 'no',
  'aria-multiline': 'true'
}

/**
 * Turns browser events into model edits. The browser never edits rows by itself, except while an
 * IME composes text; then the edited row is read back. While a surface draws the rows, all of this
 * happens in a field of its own.
 */
export function attachInput(view: EditorView): InputHandler {
  const { model, content } = view
  const abort = new AbortController()
  let focused = false
  let composing = false
  let composed: { from: number; to: number } | undefined
  let composedLength = 0
  let isReading = false
  let readOnly = view.options.readOnly ?? false
  let field: InputField | undefined
  /** The browser selection that this handler set last, to recognize its own change events. */
  const written = {
    anchor: null as Node | null,
    anchorOffset: 0,
    head: null as Node | null,
    headOffset: 0
  }

  const describe = (element: HTMLElement) => {
    for (const [name, value] of Object.entries(TEXTBOX)) element.setAttribute(name, value)
    element.setAttribute('aria-label', view.options.label ?? 'Code editor')
  }
  const setEditable = (isEditable: boolean) => {
    if (!isEditable) {
      for (const name of [...Object.keys(TEXTBOX), 'aria-label', 'role', 'contenteditable'])
        content.removeAttribute(name)
      // What the browser would give the focus goes on to the field.
      content.tabIndex = -1
      return
    }
    describe(content)
    content.setAttribute('role', 'textbox')
    content.removeAttribute('tabindex')
    // Rejecting formatting is up to the browser where it can.
    content.contentEditable = 'true'
    content.setAttribute('contenteditable', 'plaintext-only')
    if (!content.isContentEditable) content.contentEditable = 'true'
  }
  setEditable(true)

  const on = <K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void
  ) => content.addEventListener(type, listener as EventListener, { signal: abort.signal })

  /** Runs an edit and shows the caret afterwards. */
  const run = (edit: () => void) => {
    view.columnGoals = undefined
    edit()
    view.reveal()
  }

  on('keydown', event => {
    // 229 is a key that an IME or an on-screen keyboard handles.
    if (event.isComposing || event.keyCode === 229) return prepareField()
    for (let index = view.keyHandlers.length - 1; index >= 0; index--)
      if (view.keyHandlers[index]!(event)) return event.preventDefault()
    if (runKey(view, event)) event.preventDefault()
  })

  /** The field has to be up to date for whoever else changes it. */
  const prepareField = () => {
    if (!field || composing) return
    view.flush()
    if (field.isStale) field.fill()
  }

  /** The text the browser wants to replace, when that is not the selection. */
  const targetOf = (event: InputEvent): SelectionRange | undefined => {
    if (field) {
      const { selected } = field
      return selected === 'all' || model.selection.ranges.length > 1 ? undefined : selected
    }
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
    // The browser knows best which words to delete, and has them all in the field.
    if (field && !field.isStale && /^delete(?!Content|By)/.test(inputType)) return
    event.preventDefault()
    if (readOnly) return
    view.flush()
    const target = targetOf(event)
    const data = event.data ?? event.dataTransfer?.getData('text/plain')
    if (inputType === 'insertParagraph' || inputType === 'insertLineBreak')
      run(() => insertNewline(model, view.indentation))
    else if (inputType.startsWith('insert') && data) {
      const insert = data.replace(/\r\n?/g, '\n')
      let isTyped = inputType === 'insertText'
      run(() => {
        // Replaces a letter with its accented form, or a word with a suggestion.
        if (target && !isCaret(target))
          replaceSelections(model, () => ({ from: rangeFrom(target), to: rangeTo(target), insert }))
        else if (!isTyped) insertText(model, insert)
        else if (view.textHandlers.some(handle => handle(insert))) isTyped = false
        else {
          typeText(model, insert, view.options.closeBrackets !== false)
          if ('}])'.includes(insert)) alignCloser(model, view.indentation)
        }
      })
      if (isTyped) view.onTyped?.(insert)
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
        else if (direction < 0) deleteBackward(model, view.options.closeBrackets !== false)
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
    const [change] = changesTo(model.text.create(old), edited)
    if (change) {
      const { insert } = change
      const start = model.text.lineStart(row.line) + row.start
      const from = start + change.from
      // The row already shows this text, so only its description changes.
      row.setText(edited)
      const head = view.positionFromDom(selection.focusNode, selection.focusOffset)
      const isAccepted = model.edit({
        changes: [{ from, to: start + change.to, insert }],
        selection: singleSelection(head ?? from + insert.length),
        group: 'type'
      })
      if (!isAccepted) row.stale = true
      else if (insert.length) view.onTyped?.(insert.toString())
    }
    if (composed) composed = { from: composed.from, to: mainRange(model.selection).head }
    view.reveal()
    return row
  }

  /** Takes over what the browser changed in the field. */
  const readField = (from: InputField) => {
    const { isStale } = from
    const change = from.read()
    if (!change) return
    const { insert, caret } = change
    // Out of date, the field only knows what is new.
    if (isStale && !composing) insertText(model, insert)
    else {
      const changes = [{ from: change.from, to: change.to, insert: model.text.create(insert) }]
      const selection = singleSelection(caret)
      isReading = true
      if (!model.edit({ changes, selection, group: 'type' })) from.invalidate()
      isReading = false
    }
    if (composed) {
      const start = Math.min(composed.from, change.from)
      composed = { from: start, to: Math.min(start + composedLength, model.text.length) }
    }
    if (insert) view.onTyped?.(insert)
    view.reveal()
  }

  on('input', () => {
    view.columnGoals = undefined
    if (field) return readField(field)
    const row = readBack()
    if (!composing) view.repairRows(row)
  })
  on('compositionstart', () => {
    view.columnGoals = undefined
    // Composition edits a single place in a single row.
    const main = mainRange(model.selection)
    if (model.selection.ranges.length > 1) model.select({ ranges: [main], main: 0 })
    if (!field && model.text.lineAt(main.anchor) !== model.text.lineAt(main.head))
      replaceSelections(model, () => ({ insert: '' }))
    const replaced = mainRange(model.selection)
    composed = { from: rangeFrom(replaced), to: rangeTo(replaced) }
    prepareField()
    view.flush()
    composing = true
  })
  on('compositionupdate', event => (composedLength = event.data.length))
  on('compositionend', event => {
    if (field) readField(field)
    const row = field ? undefined : readBack()
    // WebKit drops a row that is empty for a moment, so the text ends up outside of all rows.
    if (!field && !row && composed) {
      const change = { ...composed, insert: model.text.create(event.data) }
      const selection = singleSelection(composed.from + event.data.length)
      model.edit({ changes: [change], selection, group: 'type' })
    }
    composing = false
    composed = undefined
    if (!field) return view.repairRows(row)
    field.invalidate()
    view.requestRender()
  })

  const setFocused = (value: boolean) => {
    focused = value
    view.dom.classList.toggle('salp-code-focused', value)
    view.requestRender()
  }
  on('focusin', event => {
    if (field && event.target === content) return field.element.focus({ preventScroll: true })
    setFocused(true)
    view.flush()
    if (!view.nativeSelection) syncSelection()
  })
  on('focusout', () => {
    composing = false
    composed = undefined
    setFocused(false)
  })

  const syncSelection = () => {
    if (!focused) return
    if (field) return composing ? field.place() : field.invalidate()
    if (composing) return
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
      if (field && focused && !composing) {
        const { selected } = field
        if (selected === 'all') selectAll(model)
        else if (selected) model.select(singleSelection(selected.anchor, selected.head))
        return
      }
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
      view.columnGoals = undefined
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
    const copied = copySelection(model)
    if (!copied) return
    event.clipboardData?.setData('text/plain', copied.text)
    if (!cut || readOnly) return
    run(() => replaceSelections(model, (_, index) => ({ ...copied.parts[index]!, insert: '' })))
  }
  on('copy', event => copy(event, false))
  on('cut', event => copy(event, true))
  on('paste', event => {
    event.preventDefault()
    const pasted = event.clipboardData?.getData('text/plain')
    if (pasted && !readOnly) run(() => pasteText(model, pasted))
  })
  on('dragstart', event => event.preventDefault())

  attachMouse(view, abort.signal, () => (view.columnGoals = undefined))

  return {
    get focused() {
      return focused
    },
    get element() {
      return field?.element ?? content
    },
    get composing() {
      return composing
    },
    get composed() {
      return composed
    },
    setDrawn(isDrawn) {
      if (isDrawn === !!field) return
      const old = field
      const wasFocused = focused
      field = undefined
      if (isDrawn) {
        field = new InputField(view)
        field.element.readOnly = readOnly
        describe(field.element)
        content.prepend(field.element)
      } else setEditable(true)
      if (wasFocused) this.element.focus({ preventScroll: true })
      if (isDrawn) setEditable(false)
      old?.dispose()
    },
    setReadOnly(value) {
      readOnly = value
      if (field) field.element.readOnly = value
    },
    offerMenu(event) {
      if (!field) return
      // The page would take the focus away from the field.
      event.preventDefault()
      view.focus()
      view.flush()
      field.offerMenu(event)
    },
    follow(changes) {
      if (!field || !composing || isReading) return
      field.follow(changes)
      if (composed)
        composed = {
          from: mapPosition(composed.from, changes, -1),
          to: mapPosition(composed.to, changes, -1)
        }
    },
    syncSelection,
    dispose() {
      abort.abort()
      field?.dispose()
    }
  }
}

/** Folds lines, or leaves the click to the application. Returns false to select as usual. */
function handleGutter(view: EditorView, event: MouseEvent): boolean {
  const part = view.gutterPartAt(event.clientX)
  if (!part || event.button !== 0) return false
  const line = view.model.text.lineAt(view.positionAt(event.clientX, event.clientY))
  for (let index = view.gutterHandlers.length - 1; index >= 0; index--)
    if (view.gutterHandlers[index]!(line, part, event)) return true
  return part === 'fold' && view.toggleFold(line)
}

/** More carets than this are of no use, but would slow every key down. */
const HIGHEST_RECTANGLE = 10_000

interface Corner {
  readonly line: number
  readonly column: number
}

/** Selects the same columns in neighbouring lines. */
function rectangle({ model, tabSize }: EditorView, start: Corner, end: Corner): Selection {
  const { text } = model
  const ranges: SelectionRange[] = []
  const step = start.line < end.line ? 1 : -1
  const count = Math.min(Math.abs(end.line - start.line) + 1, HIGHEST_RECTANGLE)
  for (let index = 0; index < count; index++) {
    const { from, to } = text.line(start.line + index * step)
    const line = text.slice(from, Math.min(to, from + LONGEST_WHOLE_LINE))
    ranges.push({
      anchor: from + offsetAt(line, start.column, tabSize),
      head: from + offsetAt(line, end.column, tabSize)
    })
  }
  // Lines that are too short for the columns only get a caret if all are.
  const reached = ranges.filter(range => !isCaret(range))
  const chosen = reached.length ? reached : ranges
  return createSelection(chosen, chosen.length - 1)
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
      const opensMenu = event.button === 2 || (isMac && event.ctrlKey)
      if (opensMenu) {
        const isSelected = ranges.some(r => rangeFrom(r) <= position && position <= rangeTo(r))
        if (!isSelected) model.select(singleSelection(position))
        return view.input.offerMenu(event)
      }
      if (event.button !== 0) return
      event.preventDefault()
      onSelect()
      view.focus()
      const clicks = Math.min(event.detail, 3)
      const start = event.shiftKey
        ? { anchor: mainRange(model.selection).anchor, head: mainRange(model.selection).anchor }
        : unitAt(position, clicks)
      const kept = event.altKey ? ranges : []
      const corner = { line: model.text.lineAt(position), column: view.columnAtX(event.clientX) }

      let pointer = event
      let frame = 0
      const extend = () => {
        const at = view.positionAt(pointer.clientX, pointer.clientY)
        const line = model.text.lineAt(at)
        if (event.altKey && clicks === 1 && line !== corner.line) {
          const column = view.columnAtX(pointer.clientX)
          return model.select(rectangle(view, corner, { line, column }))
        }
        const unit = unitAt(at, clicks)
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
