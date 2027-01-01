import {
  isCaret,
  mainRange,
  mapPosition,
  wordAt,
  type Change,
  type EditorView,
  type Update
} from '@salplabs/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import type { Call, LspConnection } from './connection'
import type { OpenDocument, Snapshot } from './documents'
import { VirtualList, type ListRow } from './list'
import { Matcher, matchOffsets } from './matching'
import { Popup } from './popup'
import { offsetOf, positionOf } from './positions'
import type { CompletionItems, CompletionList } from './protocol'
import type { Snippets } from './snippet'
import { continuesList, isJson, jsonWordStart, onlyNarrows, triggerOf } from './triggers'

/** The command that opens the menu again after an item was accepted. */
const SUGGEST_AGAIN = 'editor.action.triggerSuggest'
const INVOKED = 1
const TRIGGER_CHARACTER = 2
const INCOMPLETE = 3
const SNIPPET = 2
const AS_IS = 1
const DEPRECATED = 1
const DELAY_BEFORE_DETAILS = 80

export interface CompletionOptions {
  /** Suggestions that the server cannot know. They take the place of its own. */
  extra?(position: number): lsp.CompletionList | null
  /** Characters that open suggestions in the language of an extension. */
  triggers?(languageId: string): string
  renderIcon?(element: HTMLElement, kind: number): void
  renderMarkup?(content: string | lsp.MarkupContent): Promise<HTMLElement> | HTMLElement
}

/** Items that the server sent, and what is needed to filter them. */
interface List {
  readonly items: CompletionItems
  readonly defaults: lsp.CompletionList['itemDefaults']
  readonly isIncomplete: boolean
  readonly about: Snapshot
  /** What was typed when the server was asked. It leaves out every name that does not fit that. */
  readonly asked: string
  readonly matcher: Matcher
  readonly isInString: boolean
}

/** Suggests what could come next while the user types. */
export class Completion {
  readonly #popup: Popup
  readonly #details: Popup
  readonly #rows: VirtualList
  #list: List | null = null
  /** Where the typed part starts that the names are compared with. It moves with the text. */
  #from = 0
  #typed = ''
  #call: Call<'textDocument/completion'> | null = null
  /** The caret when the server was asked, which edits move along. */
  #askedAt = 0
  /** Where a word goes on that the server knows nothing for, or -1. */
  #nothingAt = -1
  #detailsTimer: ReturnType<typeof setTimeout> | undefined
  #detailsCall: Call<'completionItem/resolve'> | null = null
  #isAccepting = false
  readonly #unsubscribe: () => void

  constructor(
    private readonly view: EditorView,
    private readonly file: OpenDocument,
    private readonly connection: LspConnection,
    private readonly snippets: Snippets,
    private readonly options: CompletionOptions = {}
  ) {
    this.#popup = new Popup(view, 'pegea-completion')
    this.#details = new Popup(view, 'pegea-completion-details')
    this.#details.placement = this.#placeDetails
    this.#rows = new VirtualList(this.#renderRow, this.#selected, index => this.#accept(index))
    this.#popup.element.append(this.#rows.element)
    view.content.addEventListener('focusout', this.close)
    this.#unsubscribe = view.model.subscribe(this.#updated)
  }

  get isShown(): boolean {
    return this.#popup.isShown
  }

  dispose(): void {
    this.close()
    this.#popup.dispose()
    this.#details.dispose()
    this.#unsubscribe()
    this.view.content.removeEventListener('focusout', this.close)
  }

  /** Suggests something at the caret, also if nothing was typed. */
  open(): void {
    this.close()
    this.#ask()
  }

  readonly close = (): void => {
    this.#call?.cancel()
    this.#call = this.#list = null
    this.#hide()
  }

  /** Called with every text that was typed, after it is in the document. */
  onTyped(text: string): void {
    const character = text.at(-1)!
    const { languageId } = this.file
    const { head } = mainRange(this.view.model.selection)
    const more = this.options.triggers?.(languageId) ?? ''
    const kind =
      character === '\n' ? null : triggerOf(languageId, character, this.view.model.text, head, more)
    const list = this.#list
    if (kind === 'character') {
      // Whatever starts with `minecraft:` was already found for its first letter.
      if (
        /[:/]/.test(character) &&
        this.isShown &&
        list!.isInString &&
        !list!.isIncomplete &&
        list!.matcher.best.startsWith(this.#typed)
      )
        return
      this.#call?.cancel()
      return this.#ask({ triggerKind: TRIGGER_CHARACTER, triggerCharacter: character })
    }
    if (list?.isIncomplete) return this.#ask({ triggerKind: INCOMPLETE })
    // An answer that is on its way stays right while a word gets longer, and so does a list. When
    // nothing in it matches any more, the server may still know something: many match a single
    // letter with less than a whole word.
    if (kind !== 'word') this.#nothingAt = -1
    else if (!this.isShown && !this.#call && this.#nothingAt !== head) this.#ask()
  }

  /** Handles a key while the menu is open. */
  onKey(event: KeyboardEvent): boolean {
    const { key } = event
    if (event.ctrlKey && key === ' ') {
      this.open()
      return true
    }
    if (!this.isShown || event.ctrlKey || event.metaKey || event.altKey) return false
    switch (key) {
      case 'ArrowDown':
      case 'ArrowUp':
        this.#rows.move(key === 'ArrowDown' ? 1 : -1)
        return true
      case 'PageDown':
      case 'PageUp':
        this.#rows.movePage(key === 'PageDown' ? 1 : -1)
        return true
      case 'Enter':
      case 'Tab':
        if (event.shiftKey) return false
        this.#accept(this.#rows.selected)
        return true
      case 'Escape':
        this.close()
        return true
    }
    return false
  }

  /** Accepts the selected item if the character that was typed says so. */
  onText(text: string): boolean {
    if (!this.isShown || text.length !== 1 || !this.#typed) return false
    const { commitCharacters } = this.#itemAt(this.#rows.selected)
    if ((commitCharacters ?? this.#list!.defaults?.commitCharacters)?.includes(text))
      this.#accept(this.#rows.selected)
    return false
  }

  readonly #updated = ({ changes }: Update): void => {
    if (this.#nothingAt >= 0 && changes.length) {
      const [{ from, to, insert }] = changes as [Change]
      const isLonger =
        changes.length === 1 &&
        from === this.#nothingAt &&
        to === from &&
        continuesList(this.file.languageId, insert.toString(), false)
      this.#nothingAt = isLonger ? to + insert.length : -1
    }
    if ((!this.#list && !this.#call) || this.#isAccepting) return
    const { selection } = this.view.model
    const { head } = mainRange(selection)
    if (!changes.length) {
      // Only the selection changed. It also does when a bracket is stepped over.
      if (!isCaret(mainRange(selection)) || head < this.#from || head !== this.#askedAt)
        this.close()
      return
    }
    const { from, to, insert } = changes[0]!
    // Deleting beyond the start of the word ends it, and so does a new line.
    if (from < this.#from ? to >= this.#from : from <= this.#askedAt && insert.lines > 1)
      return this.close()
    // Other carets type the same, but any other edit can add or remove what the list leaves out.
    const isElsewhere =
      selection.ranges.length < 2 &&
      changes.some(it => it.to < this.#from || it.from > this.#askedAt)
    this.#from = mapPosition(this.#from, changes, -1)
    this.#askedAt = head
    if (isElsewhere) this.#ask()
    this.#filter()
  }

  #ask(context: lsp.CompletionContext = { triggerKind: INVOKED }): void {
    const { selection } = this.view.model
    const main = mainRange(selection)
    if (selection.ranges.length > 1 && !selection.ranges.every(isCaret)) return
    const about = this.file.snapshot()
    this.#askedAt = main.head
    this.#nothingAt = -1
    if (!this.#list) this.#from = main.head
    const extra = this.options.extra?.(main.head)
    if (extra) return this.#show(extra, about, main.head)
    this.#call?.cancel()
    this.#call = this.connection.request('textDocument/completion', {
      ...this.file.placeOf(main.head),
      context
    })
    void this.#receive(this.#call, about, main.head)
  }

  async #receive(
    call: Call<'textDocument/completion'>,
    about: Snapshot,
    position: number
  ): Promise<void> {
    const answer = await call.orUndefined()
    if (this.#call !== call) return
    this.#call = null
    const list = Array.isArray(answer) ? { isIncomplete: false, items: answer } : answer
    const isOld = about.text !== this.view.model.text
    if (list?.items.length) {
      this.#show(list, about, position)
      // What was typed in the meantime can match something that the server left out.
      if (isOld && this.#list && (list.isIncomplete || !this.isShown))
        this.#ask({ triggerKind: INCOMPLETE })
      return
    }
    const isNothing =
      answer !== undefined &&
      onlyNarrows(this.file.languageId) &&
      wordStart(about.text, position) < position
    const isSameWord = !isOld || this.#isInWord()
    if (isOld && isSameWord && !isNothing) return this.#ask()
    if (isNothing && isSameWord) this.#nothingAt = this.#askedAt
    // A list without matches stays, because deleting a character can bring it back.
    if (!this.#list || this.isShown) this.close()
  }

  #isInWord(): boolean {
    const { text, selection } = this.view.model
    const typed = text.slice(this.#from, Math.max(this.#from, mainRange(selection).head))
    return !!typed && continuesList(this.file.languageId, typed, false)
  }

  #show(answer: CompletionList, about: Snapshot, position: number): void {
    const { items, itemDefaults: defaults, isIncomplete } = answer
    const { text } = about
    const isJsonFile = isJson(this.file.languageId)
    const shapeAt = (index: number) => items.shapeAt?.(index) ?? items.at(index)!
    const order = new Int32Array(items.length).map((_, i) => i)
    const labels = items.labels ?? Array.from(order, i => items.at(i)!.label)
    let { start, names } = namesOf(
      items.names ?? labels.map((label, i) => shapeAt(i).filterText ?? label),
      index => rangeOfItem(shapeAt(index), defaults)?.start,
      about,
      position
    )
    if (isJsonFile) start = jsonWordStart(text, position, start)
    const at = this.file.offsetAt(about, positionOf(text, start), -1)
    if (at < 0) return this.close()
    this.#from = at
    if (!items.isSorted) {
      const keys = labels.map((label, i) => shapeAt(i).sortText ?? label)
      if (keys.some((key, i) => keys[i - 1]! > key))
        order.sort((a, b) => +(keys[a]! > keys[b]!) - +(keys[a]! < keys[b]!))
    }
    this.#list = {
      items,
      defaults,
      isIncomplete,
      about,
      asked: text.slice(start, position),
      matcher: new Matcher(
        names,
        order,
        labels.findIndex((_, i) => shapeAt(i).preselect)
      ),
      isInString: isJsonFile && start > 0 && text.slice(start - 1, start) === '"'
    }
    this.#filter()
  }

  /** Compares the names with what is in front of the caret now. */
  #filter(): void {
    const list = this.#list
    if (!list) return
    const { text, selection } = this.view.model
    const { head } = mainRange(selection)
    if (head < this.#from || head - this.#from > 256) return this.close()
    this.#typed = text.slice(this.#from, head)
    const { languageId } = this.file
    const isWord = continuesList(languageId, this.#typed, list.isInString)
    // Names can have more than a word, such as the rules in `// salp-ignore std/molang/number`.
    if (!isWord && (isJson(languageId) || /\s/.test(this.#typed))) return this.close()
    const { matcher } = list
    matcher.filter(this.#typed)
    // Nothing matches, but deleting a character of a word can bring the list back.
    if (!matcher.count) return isWord ? this.#hide() : this.close()
    const isNew = !this.isShown
    this.#rows.reset(matcher.count)
    this.#popup.show(this.#from, false)
    if (isNew) this.view.textbox.setAttribute('aria-controls', this.#rows.element.id)
    this.#selected()
    // More was deleted than was typed since the server was asked, so more names fit.
    if (!this.#typed.startsWith(list.asked)) this.#ask()
  }

  #hideDetails(): void {
    clearTimeout(this.#detailsTimer)
    this.#detailsCall?.cancel()
    this.#detailsCall = null
    this.#details.hide()
  }

  #hide(): void {
    this.#hideDetails()
    if (!this.isShown) return
    this.#popup.hide()
    this.view.textbox.removeAttribute('aria-controls')
    this.view.textbox.removeAttribute('aria-activedescendant')
  }

  #itemAt(row: number): lsp.CompletionItem {
    const { items, matcher } = this.#list!
    return items.at(matcher.at(row))!
  }

  readonly #renderRow = ({ element, icon, label, detail }: ListRow, row: number): void => {
    const item = this.#itemAt(row)
    const isDeprecated = item.deprecated || item.tags?.includes(DEPRECATED)
    element.classList.toggle('pegea-list-deprecated', !!isDeprecated)
    this.options.renderIcon?.(icon, item.kind ?? 0)
    renderMatch(label, item.label, matchOffsets(item.label, this.#typed))
    if (item.labelDetails?.detail) label.append(item.labelDetails.detail)
    detail.textContent = item.detail ?? item.labelDetails?.description ?? ''
  }

  readonly #selected = (): void => {
    this.view.textbox.setAttribute('aria-activedescendant', this.#rows.selectedId)
    this.#hideDetails()
    if (this.options.renderMarkup)
      this.#detailsTimer = setTimeout(() => void this.#showDetails(), DELAY_BEFORE_DETAILS)
  }

  async #showDetails(): Promise<void> {
    const { matcher } = this.#list!
    const { selected } = this.#rows
    const item = this.#itemAt(selected)
    const index = matcher.at(selected)
    let { documentation } = item
    if (!documentation && item.data != null) {
      const call = this.connection.request('completionItem/resolve', item)
      this.#detailsCall = call
      documentation = (await call.orUndefined())?.documentation
      if (this.#detailsCall !== call) return
      this.#detailsCall = null
    }
    if (!documentation) return
    const content = await this.options.renderMarkup!(documentation)
    if (!this.isShown || this.#list!.matcher !== matcher) return
    if (matcher.at(this.#rows.selected) !== index) return
    this.#details.explain(this.#from, false, content)
  }

  /** Beside the menu if there is room, and else above or below it. */
  readonly #placeDetails = (width: number, height: number): void => {
    const menu = this.#popup.element.getBoundingClientRect()
    let x = menu.right + 4
    let y = Math.min(menu.top, innerHeight - height)
    if (x + width > innerWidth) x = menu.left - width - 4
    if (x < 0) {
      x = menu.left
      y = menu.bottom + 4
      if (y + height > innerHeight) y = menu.top - height - 4
    }
    this.#details.element.style.transform = `translate(${x}px,${Math.max(0, y)}px)`
  }

  #accept(row: number): void {
    const { about, defaults } = this.#list!
    const item = this.#itemAt(row)
    const { file, view } = this
    const typedFrom = this.#from
    const { model } = view
    const { head } = mainRange(model.selection)
    const range = rangeOfItem(item, defaults)
    const start = range ? file.offsetAt(about, range.start, -1) : wordStart(model.text, typedFrom)
    const end = range ? file.offsetAt(about, range.end, 1) : head
    const from = start < 0 ? typedFrom : Math.min(start, head)
    const to = Math.max(end, head)
    // The other carets complete the same word, or get the text where they are.
    const typed = model.text.slice(from, to)
    const places = [{ from, to }]
    const isApart = (from: number, to: number) =>
      places.every(place => to <= place.from || from >= place.to)
    for (const { head: caret } of model.selection.ranges) {
      const start = caret - (head - from)
      const end = caret + (to - head)
      const isSame =
        start >= 0 && end <= model.text.length && model.text.slice(start, end) === typed
      const place = isSame ? { from: start, to: end } : { from: caret, to: caret }
      if (caret !== head && isApart(place.from, place.to)) places.push(place)
    }
    const others: Change[] = []
    for (const edit of item.additionalTextEdits ?? []) {
      const otherFrom = file.offsetAt(about, edit.range.start, 1)
      const otherTo = file.offsetAt(about, edit.range.end, -1)
      if (otherFrom >= 0 && otherTo >= otherFrom && isApart(otherFrom, otherTo))
        others.push({ from: otherFrom, to: otherTo, insert: model.text.create(edit.newText) })
    }
    const text = item.textEdit?.newText ?? item.textEditText ?? item.insertText ?? item.label
    const format = item.insertTextFormat ?? defaults?.insertTextFormat
    const keepsIndent = (item.insertTextMode ?? defaults?.insertTextMode) === AS_IS
    this.close()
    this.#isAccepting = true
    // Text without stops goes the same way, apart from its dollar signs.
    const template = format === SNIPPET ? text : text.replace(/[$}\\]/g, '\\$&')
    this.snippets.insert(places, template, { others, keepsIndent })
    this.#isAccepting = false
    if (item.command?.command === SUGGEST_AGAIN) this.#ask()
    else if (item.command)
      void this.connection.request('workspace/executeCommand', item.command).orUndefined()
  }
}

/** The range that an item replaces, up to the end of the word that the caret is in. */
function rangeOfItem(
  { textEdit }: lsp.CompletionItem,
  defaults: lsp.CompletionList['itemDefaults']
): lsp.Range | undefined {
  if (textEdit) return 'range' in textEdit ? textEdit.range : textEdit.replace
  const range = defaults?.editRange
  return range && ('replace' in range ? range.replace : range)
}

function wordStart(text: Snapshot['text'], position: number): number {
  const { anchor, head } = wordAt(text, position)
  const start = Math.min(anchor, head)
  if (start >= position) return position
  return /^[\p{L}\p{N}_]/u.test(text.slice(start, start + 1)) ? start : position
}

/**
 * The names that are compared with what is typed, and where that starts. Items can start at
 * different places: after `Math.`, `[Symbol]` replaces the dot, and members start behind it. The
 * latest of these is the start, if the others have the characters up to there, which they leave
 * out. Otherwise it is the earliest.
 */
function namesOf(
  names: readonly string[],
  startAt: (index: number) => lsp.Position | undefined,
  { text }: Snapshot,
  position: number
): { start: number; names: readonly string[] } {
  const wordFrom = wordStart(text, position)
  let previous: lsp.Position | undefined
  let offset = wordFrom
  const startOf = (index: number) => {
    const start = startAt(index)
    if (!start) return wordFrom
    if (previous?.line !== start.line || previous.character !== start.character) {
      previous = start
      offset = Math.min(position, offsetOf(text, start))
    }
    return offset
  }
  let earliest = position
  let latest = 0
  // Nearly all items have the same range, often even the same object.
  for (let index = 0; index < names.length; index++) {
    const start = startOf(index)
    if (start < earliest) earliest = start
    if (start > latest) latest = start
  }
  if (earliest === latest) return { start: latest, names }
  const skipped = text.slice(earliest, latest)
  const shorter: string[] = []
  for (let index = 0; index < names.length; index++) {
    const name = names[index]!
    const start = startOf(index)
    const rest = start < latest ? textAfter(name, skipped.slice(start - earliest)) : name
    if (rest === null) return { start: earliest, names }
    shorter.push(rest)
  }
  return { start: latest, names: shorter }
}

/** The next word of a name behind what was typed: `size` for `(await p).size` and `p.`. */
function textAfter(name: string, typed: string): string | null {
  let end = 0
  for (const character of typed.replace(/\s/g, '')) {
    const at = name.indexOf(character, end)
    if (at < 0) return null
    end = at + character.length
  }
  return name.slice(end).replace(/^[^\p{L}\p{N}_$#]+/u, '')
}

function renderMatch(element: HTMLElement, name: string, offsets: readonly number[]): void {
  element.textContent = ''
  let at = 0
  for (let index = 0; index < offsets.length; index++) {
    const from = offsets[index]!
    let to = from + 1
    while (offsets[index + 1] === to) {
      to++
      index++
    }
    if (from > at) element.append(name.slice(at, from))
    const mark = document.createElement('mark')
    mark.textContent = name.slice(from, to)
    element.append(mark)
    at = to
  }
  if (at < name.length) element.append(name.slice(at))
}
