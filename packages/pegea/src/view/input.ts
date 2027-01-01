import { changesTo, movePast, type Change, type Changes } from '../model/changes'
import { insertText, replaceSelections, selectAll, typeText, wordAt } from '../model/commands'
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
import { deleteBack, deleteForward, isMac, runKey } from './keymap'
import { LONGEST_WHOLE_LINE, type Row } from './row'
import { offsetAt } from '../text/columns'

export interface InputHandler {
  readonly focused: boolean
  /** What has the keyboard: a small field, or on touch devices the rows. */
  readonly element: HTMLElement
  /** The text that the IME is still changing, which has to be underlined. */
  readonly composed: { readonly from: number; readonly to: number } | undefined
  setReadOnly(readOnly: boolean): void
  /** Goes on with the model that the view has now. */
  open(): void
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
 * Turns browser events into model edits. The keyboard belongs to a field of its own, which only the
 * system edits by itself, for example to compose text; that is read back.
 *
 * Touch devices need the text in place for their selection handles and magnifier, so there the
 * rows are editable, and the edited one is read back.
 */
export function attachInput(view: EditorView): InputHandler {
  const { content } = view
  let { model } = view
  const abort = new AbortController()
  let focused = false
  let composed: { from: number; to: number } | undefined
  let composedLength = 0
  /** Where the composition began. The rows on the page keep their places of then until it ends. */
  let composedStart = 0
  let isReading = false
  let readOnly = view.options.readOnly ?? false
  const field = view.nativeSelection ? undefined : new InputField(view)
  /** The browser selection that this handler set last, to recognize its own change events. */
  let written: Parameters<globalThis.Selection['setBaseAndExtent']> | undefined
  const isWritten = (now: globalThis.Selection) =>
    now.anchorNode === written?.[0] &&
    now.anchorOffset === written[1] &&
    now.focusNode === written[2] &&
    now.focusOffset === written[3]

  const element = field?.element ?? content
  for (const [name, value] of Object.entries(TEXTBOX)) element.setAttribute(name, value)
  element.setAttribute('aria-label', view.options.label ?? 'Code editor')
  if (field) {
    field.element.readOnly = readOnly
    content.prepend(element)
    // What the browser would give the focus goes on to the field.
    content.tabIndex = -1
  } else {
    content.setAttribute('role', 'textbox')
    // Rejecting formatting is up to the browser where it can.
    content.setAttribute('contenteditable', 'plaintext-only')
    if (!content.isContentEditable) content.contentEditable = 'true'
  }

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
    if (!field || composed) return
    view.flush()
    if (field.isStale) field.fill()
  }

  /** The text the browser wants to replace, when that is not the selection. */
  const targetOf = (event: InputEvent): SelectionRange | undefined => {
    if (model.selection.ranges.length > 1) return
    if (field) {
      const { selected } = field
      return selected === 'all' ? undefined : selected
    }
    const [range] = event.getTargetRanges()
    if (!range) return
    const anchor = view.positionFromDom(range.startContainer, range.startOffset)
    const head = view.positionFromDom(range.endContainer, range.endOffset)
    if (anchor === null || head === null) return undefined
    const main = mainRange(model.selection)
    return anchor === rangeFrom(main) && head === rangeTo(main) ? undefined : { anchor, head }
  }

  on('beforeinput', event => {
    const { inputType } = event
    if (composed || event.isComposing || inputType === 'insertCompositionText' || !event.cancelable)
      return
    // The browser knows best which words to delete, and has them all in the field.
    if (field && !field.isStale && /^delete(?!Content|By)/.test(inputType)) return
    event.preventDefault()
    if (readOnly) return
    view.flush()
    view.columnGoals = undefined
    const data = event.data ?? event.dataTransfer?.getData('text/plain')
    const deleting = inputType.startsWith('delete')
    let typed: string | undefined
    if (inputType === 'insertParagraph' || inputType === 'insertLineBreak')
      insertNewline(model, view.indentation)
    else if (deleting || (inputType.startsWith('insert') && data)) {
      const target = targetOf(event)
      const insert = deleting ? '' : data!.replace(/\r\n?/g, '\n')
      if (inputType === 'insertText') typed = insert
      // Replaces a letter with its accented form, or a word with a suggestion.
      if (target && !isCaret(target) && (!deleting || isCaret(mainRange(model.selection))))
        replaceSelections(
          model,
          () => ({ from: rangeFrom(target), to: rangeTo(target), insert }),
          deleting ? 'delete' : undefined
        )
      else if (deleting) {
        const remove = inputType.endsWith('Forward') ? deleteForward : deleteBack
        remove(view, false)
      } else if (!typed) insertText(model, insert)
      else if (view.textHandlers.some(handle => handle(insert))) typed = undefined
      else {
        typeText(model, insert, view.options.closeBrackets !== false)
        if ('}])'.includes(insert)) alignCloser(model, view.indentation)
      }
    } else if (inputType === 'historyUndo') model.undo()
    else if (inputType === 'historyRedo') model.redo()
    else return
    view.reveal()
    if (typed) view.onTyped?.(typed)
  })

  const applyInput = (change: Change, head = change.from + change.insert.length) => {
    isReading = true
    const isApplied = model.edit({
      changes: [change],
      selection: singleSelection(head),
      group: 'type'
    })
    isReading = false
    return isApplied
  }

  /** Takes over what the browser changed in the row that holds its caret. */
  const readBack = (fromComposition: boolean): Row | undefined => {
    // The browser can finish an IME update after another editor replaced its text.
    if (fromComposition && !composed) return undefined
    const selection = getSelection()
    const row = view.rows.holding(selection?.focusNode ?? null)
    if (!row) return undefined
    const edited = row.element.textContent
    const [change] = changesTo(model.text.create(row.text), edited)
    if (change) {
      const { insert } = change
      const start = composed
        ? row.from + composed.from - composedStart
        : model.text.lineStart(row.line) + row.start
      // The row already shows this text, so only its description changes.
      row.setText(edited)
      const head =
        view.positionFromDom(selection!.focusNode!, selection!.focusOffset)! - row.from + start
      if (!applyInput({ from: start + change.from, to: start + change.to, insert }, head))
        row.stale = true
      else if (insert.length) view.onTyped?.(insert.toString())
    }
    if (composed) composed.to = mainRange(model.selection).head
    view.reveal()
    return row
  }

  /** Takes over what the browser changed in the field. */
  const readField = (field: InputField, fromComposition: boolean) => {
    // As above, and the field has to show what is there now.
    if (fromComposition && !composed) {
      field.open()
      return field.fill()
    }
    const { isStale } = field
    const change = field.read()
    if (!change) return
    const { insert, caret } = change
    // Out of date, the field only knows what is new.
    if (isStale && !composed) insertText(model, insert)
    else {
      const { from, to } = change
      if (!applyInput({ from, to, insert: model.text.create(insert) }, caret)) field.invalidate()
    }
    if (composed) {
      composed.from = Math.min(composed.from, change.from)
      composed.to = Math.min(composed.from + composedLength, model.text.length)
    }
    if (insert) view.onTyped?.(insert)
    view.reveal()
  }

  on('input', event => {
    view.columnGoals = undefined
    const fromComposition = event.isComposing || event.inputType === 'insertCompositionText'
    if (field) return readField(field, fromComposition)
    const row = readBack(fromComposition)
    if (!composed) view.repairRows(row)
  })
  on('compositionstart', () => {
    view.columnGoals = undefined
    // Composition edits a single place in a single row.
    const main = mainRange(model.selection)
    if (model.selection.ranges.length > 1) model.select(singleSelection(main.anchor, main.head))
    if (!field && model.text.lineAt(main.anchor) !== model.text.lineAt(main.head))
      replaceSelections(model, () => ({ insert: '' }))
    const replaced = mainRange(model.selection)
    prepareField()
    view.flush()
    composedStart = rangeFrom(replaced)
    composed = { from: composedStart, to: rangeTo(replaced) }
  })
  on('compositionupdate', event => (composedLength = event.data.length))
  on('compositionend', event => {
    if (field) {
      readField(field, true)
      composed = undefined
      field.invalidate()
      return view.requestRender()
    }
    const row = readBack(true)
    // WebKit drops a row that is empty for a moment, so the text ends up outside of all rows.
    if (!row && composed) applyInput({ ...composed, insert: model.text.create(event.data) })
    composed = undefined
    view.repairRows(row)
  })

  const setFocused = (value: boolean) => {
    focused = value
    view.dom.classList.toggle('salp-code-focused', value)
    view.requestRender()
  }
  on('focusin', event => {
    if (field && event.target === content) return element.focus({ preventScroll: true })
    setFocused(true)
    // The field gets its text after a pause, so the next frame is soon enough.
    if (field) syncSelection()
    else view.flush()
  })
  on('focusout', () => {
    composed = undefined
    setFocused(false)
  })

  const syncSelection = () => {
    if (!focused) return
    if (field) return composed ? field.place() : field.invalidate()
    if (composed) return
    const { anchor, head } = mainRange(model.selection)
    const selection = getSelection()
    const focus = view.domNode(head)
    const offset = view.domOffset
    const base = anchor === head ? focus : view.domNode(anchor)
    if (!base || !focus || !selection) return
    written = [base, view.domOffset, focus, offset]
    if (!isWritten(selection)) selection.setBaseAndExtent(...written)
  }

  // Touch handles, screen readers and the browser's menu move the selection by themselves.
  document.addEventListener(
    'selectionchange',
    () => {
      if (!focused || composed) return
      if (field) {
        const { selected } = field
        if (selected === 'all') selectAll(model)
        else if (selected) model.select(singleSelection(selected.anchor, selected.head))
        return
      }
      const selection = getSelection()
      if (!selection?.anchorNode || !selection.focusNode || isWritten(selection)) return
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

  const copy = (event: ClipboardEvent) => {
    event.preventDefault()
    const copied = copySelection(model)
    if (!copied) return
    event.clipboardData?.setData('text/plain', copied.text)
    if (event.type === 'cut' && !readOnly)
      run(() => replaceSelections(model, (_, index) => ({ ...copied.parts[index]!, insert: '' })))
  }
  on('copy', copy)
  on('cut', copy)
  on('paste', event => {
    event.preventDefault()
    const pasted = event.clipboardData?.getData('text/plain')
    if (pasted && !readOnly) run(() => pasteText(model, pasted))
  })
  on('dragstart', event => event.preventDefault())

  attachMouse(view, abort.signal)

  return {
    get focused() {
      return focused
    },
    element,
    get composed() {
      return composed
    },
    setReadOnly(value) {
      readOnly = value
      if (field) field.element.readOnly = value
    },
    open() {
      model = view.model
      field?.open()
      composed = undefined
      if (focused) field?.invalidate()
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
      if (!composed || isReading) return
      const from = composed.from
      // Whoever replaces what the IME still changes ends the composition.
      composed = movePast([composed], changes, false)?.[0]
      if (composed) field?.shift(composed.from - from)
      else field?.fill()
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
export function rectangle({ model, tabSize }: EditorView, start: Corner, end: Corner): Selection {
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
function attachMouse(view: EditorView, signal: AbortSignal): void {
  const { canvas, dom } = view
  let pointerType = 'mouse'
  canvas.addEventListener('pointerdown', event => (pointerType = event.pointerType), { signal })

  /** The unit that a double or triple click selects and a drag then extends by. */
  const unitAt = (position: number, clicks: number): SelectionRange => {
    const { model } = view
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
      const { model } = view
      const { ranges } = model.selection
      // Opens the menu.
      if (event.button === 2 || (isMac && event.ctrlKey)) {
        if (!ranges.some(r => rangeFrom(r) <= position && position <= rangeTo(r)))
          model.select(singleSelection(position))
        return view.input.offerMenu(event)
      }
      if (event.button !== 0) return
      event.preventDefault()
      const clicked = view.labelAt(event.clientX, event.clientY)
      if (clicked?.label.onClick) return clicked.label.onClick(clicked.position)
      view.columnGoals = undefined
      view.focus()
      const clicks = Math.min(event.detail, 3)
      const start = event.shiftKey
        ? unitAt(mainRange(model.selection).anchor, 1)
        : unitAt(position, clicks)
      const kept = event.altKey ? ranges : []
      const corner = { line: model.text.lineAt(position), column: view.columnAtX(event.clientX) }

      let pointer = event
      let frame = 0
      const extend = () => {
        if (view.model !== model) return stop()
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
        if (!drag.signal.aborted) frame = requestAnimationFrame(scroll)
      }
      const drag = new AbortController()
      const until = { signal: drag.signal }
      const stop = () => {
        cancelAnimationFrame(frame)
        drag.abort()
      }
      extend()
      frame = requestAnimationFrame(scroll)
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
