import {
  isCaret,
  mainRange,
  mapPosition,
  rangeFrom,
  rangeTo,
  singleSelection,
  type EditorView,
  type Text,
  type Update
} from '@salplabs/pegea'
import { escapeForSearch, Search, type SearchQuery } from '@salplabs/pegea/extensions/search'

export type EditorPanelAction = {
  title: string
  /** The LSP code action kind, like `quickfix` or `refactor.extract`, which groups the menu. */
  kind?: string
  preferred?: boolean
  disabled?: string
  run: () => void
}

/** Where a dialog opens. */
interface Placed {
  /** A position in the text, or null for the stack at the top of the editor. */
  anchor: number | null
  /** How far the pointer was from that position, so that a panel can open at the pointer. */
  anchorOffset?: { dx: number; dy: number }
}

export interface EditorPrompt extends Placed {
  kind: 'prompt'
  id: number
  title: string
  description: string
  submit: string
  field?: {
    name: string
    value: string
    validate?(value: string): string | null
    /** Called with each valid value while typing. Cancelling has to undo what it does. */
    preview?(value: string): void
  }
  complete(value: string | null): void
}

export interface EditorActions extends Placed {
  kind: 'actions'
  id: number
  actions: readonly EditorPanelAction[]
  /** What the actions answer, like the problem under the selection. */
  detail?: string
}

export type EditorListItem = {
  /** Stable identity across refreshes, so focus survives rebuilt items. */
  key?: string | number
  title: string
  detail?: string
  description?: string
  icon?: string
  /** Project-relative path; when set, the list resolves a file-type icon lazily like Quick Open. */
  filePath?: string
  /** Trailing muted location, e.g. `12:5`, kept separate from the directory line. */
  location?: string
  severity?: 'error' | 'warning' | 'info' | 'hint'
  actions?: readonly { title: string; run: () => void }[]
  run?: () => void | Promise<void>
}

export interface EditorList extends Placed {
  kind: 'list'
  id: number
  title: string
  icon: string
  items: readonly EditorListItem[]
  emptyMessage: string
  closeOnSelect: boolean
  source?: 'references' | 'diagnostics'
  /** Reads the items again for each snapshot, for a list that follows the text. */
  refresh?(): readonly EditorListItem[]
  dispose?(): void
}

export type EditorDialog = EditorPrompt | EditorActions | EditorList

export type EditorMessage = {
  message: string
  severity: 'error' | 'warning' | 'info'
}

export type EditorSearchModel = {
  hasSelection: boolean
  query: SearchQuery
  focus: 'search' | 'replace'
  /** Goes up with every request to focus a field. */
  request: number
  readonly: boolean
  status: string
  error: boolean
  invalid: boolean
  disabled: boolean
}

export type EditorPanelsSnapshot = {
  panels: EditorPanels
  search: EditorSearchModel | null
  dialog: EditorDialog | null
  messages: readonly (EditorMessage & { id: number })[]
}

type Options<T extends EditorDialog> = Omit<T, 'kind' | 'id' | 'anchor' | 'complete'> & {
  anchor?: number | null
}

const LONGEST_SEED = 1000
const MESSAGE_MS = 6000
const MOST_MESSAGES = 5

/** Panels never cover more than half of the editor as far as scrolling to a position goes. */
const LARGEST_INSET = 1 / 2

let lastId = 0

/** The search, dialogs and messages of one editor. The IDE renders them. */
export class EditorPanels {
  private stopSearch?: () => void
  private search: Search | null = null
  /** Replaces in the background without a panel. */
  private replacing: Search | null = null
  /** The last query stays for the keys that go on searching without a panel. */
  private query: SearchQuery = { text: '' }
  private searchFocus: Pick<EditorSearchModel, 'focus' | 'request'> = {
    focus: 'search',
    request: 0
  }
  private dialog: EditorDialog | null = null
  private messages: EditorPanelsSnapshot['messages'] = []
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  /** Where the pointer was pressed last. A key means that it is not what started an action. */
  private pointer: { x: number; y: number } | null = null
  /** What had the keyboard last: the code, or something between its lines like a peek. */
  private focused: HTMLElement | null = null
  private frame = 0
  private readonly abort = new AbortController()
  private readonly unsubscribe: () => void

  constructor(
    readonly view: EditorView,
    private readonly publish: (snapshot: EditorPanelsSnapshot | null) => void
  ) {
    const options = { signal: this.abort.signal, capture: true }
    const pressed = ({ clientX: x, clientY: y }: MouseEvent) => (this.pointer = { x, y })
    view.dom.addEventListener('mousedown', pressed, options)
    view.dom.addEventListener('contextmenu', pressed, options)
    view.dom.addEventListener('keydown', () => (this.pointer = null), options)
    view.dom.addEventListener(
      'focusin',
      ({ target }) => (this.focused = target as HTMLElement),
      options
    )
    this.unsubscribe = view.model.subscribe(update => this.updated(update))
  }

  dispose(): void {
    this.abort.abort()
    this.unsubscribe()
    cancelAnimationFrame(this.frame)
    for (const timer of this.timers) clearTimeout(timer)
    this.stopSearch?.()
    this.replacing?.dispose()
    this.replacing = null
    settle(this.dialog)
    this.publish(null)
  }

  get isSearching(): boolean {
    return !!this.search
  }

  get hasDialog(): boolean {
    return !!this.dialog
  }

  /** Height at the top that panels cover, so that what is scrolled to stays below them. */
  setInset(height: number): void {
    this.view.topInset = Math.min(height, this.view.height * LARGEST_INSET)
  }

  /** Shows what changed right away. */
  private show(): void {
    if (this.abort.signal.aborted) return
    cancelAnimationFrame(this.frame)
    this.frame = 0
    this.publish({
      panels: this,
      search: this.search && this.searchModel(this.search),
      dialog:
        this.dialog?.kind === 'list' && this.dialog.refresh
          ? { ...this.dialog, items: this.dialog.refresh() }
          : this.dialog,
      messages: this.messages
    })
  }

  /** Shows it with the next frame, for changes that come with every key. */
  readonly refresh = (): void => {
    this.frame ||= requestAnimationFrame(() => this.show())
  }

  private updated({ changes }: Update): void {
    const { dialog } = this
    if (!changes.length || !dialog) return
    if (dialog.anchor !== null) {
      const anchor = mapPosition(dialog.anchor, changes, 1)
      if (anchor === dialog.anchor) return
      this.dialog = { ...dialog, anchor }
    } else if (dialog.kind !== 'list' || !dialog.refresh) return
    this.refresh()
  }

  // Search

  private searchModel(search: Search): EditorSearchModel {
    const { query, error, count, index, isComplete, isCapped } = search
    const isInvalid = !!error
    const isEmpty = !count && isComplete
    let status = ''
    if (isInvalid) status = 'Invalid expression'
    else if (query.text) {
      if (isEmpty) status = 'No results'
      else if (isCapped) status = `${count}+ matches`
      else if (!isComplete) status = count ? `${count}+ matches` : 'Searching…'
      else if (index) status = `${index} of ${count}`
      else status = `${count} ${count === 1 ? 'match' : 'matches'}`
    }
    return {
      ...this.searchFocus,
      hasSelection: search.hasSelection,
      query,
      readonly: !!this.view.options.readOnly,
      status,
      invalid: isInvalid,
      error: isInvalid || (!!query.text && isEmpty),
      disabled: isInvalid || !query.text || isEmpty
    }
  }

  openSearch(withReplace = false): void {
    const { view, search } = this
    const { model } = view
    const range = mainRange(model.selection)
    // Keys within the open panel only move the focus. What the user wrote there stays.
    if ((!search || view.hasFocus) && !isCaret(range)) {
      const from = rangeFrom(range)
      const selected = model.text.slice(from, Math.min(rangeTo(range), from + LONGEST_SEED))
      this.query = { ...this.query, text: escapeForSearch(selected), isRegex: false }
    }
    this.searchFocus = {
      focus: withReplace && !view.options.readOnly ? 'replace' : 'search',
      request: ++lastId
    }
    if (search) search.query = this.query
    else {
      const search = (this.search = new Search(view))
      this.stopSearch = view.use(() => () => search.dispose())
      this.search.query = this.query
      this.search.onChange = this.refresh
    }
    this.show()
  }

  setQuery(change: Partial<SearchQuery>): void {
    this.query = { ...this.query, ...change }
    if (!this.search) return
    this.search.query = this.query
    this.show()
  }

  closeSearch(): boolean {
    if (!this.search) return false
    this.stopSearch?.()
    this.stopSearch = undefined
    this.search = null
    this.query = { ...this.query, inSelection: false }
    this.show()
    this.view.focus()
    return true
  }

  /** Does something with the matches. Without a query, the user can enter one first. */
  withSearch(run: (search: Search) => unknown): void {
    const { search, query, view } = this
    if (!query.text || search?.error) return this.openSearch()
    if (search) {
      run(search)
      this.show()
      return
    }
    const once = new Search(view)
    once.query = query
    const result = once.error ? undefined : run(once)
    if (!(result instanceof Promise)) return once.dispose()
    this.replacing?.dispose()
    this.replacing = once
    void result.finally(() => {
      if (this.replacing !== once) return
      once.dispose()
      this.replacing = null
    })
  }

  // Dialogs

  private place(anchor: number | null | undefined): Placed {
    if (anchor !== undefined) return { anchor }
    const { view, pointer } = this
    if (pointer) {
      const position = view.positionAt(pointer.x, pointer.y)
      const box = view.boxOf(position)
      if (box)
        return {
          anchor: position,
          anchorOffset: { dx: pointer.x - box.left, dy: pointer.y - box.bottom }
        }
    }
    return { anchor: rangeFrom(mainRange(view.model.selection)) }
  }

  private openDialog(dialog: EditorDialog): void {
    const { dialog: previous } = this
    this.dialog = dialog
    settle(previous)
    this.show()
  }

  /** Closes the dialog, or only one of a kind. */
  closeDialog(
    value: string | null = null,
    { source, keepsFocus = false }: { source?: EditorList['source']; keepsFocus?: boolean } = {}
  ): boolean {
    const { dialog } = this
    if (!dialog || (source && (dialog.kind !== 'list' || dialog.source !== source))) return false
    this.dialog = null
    if (dialog.kind === 'prompt') dialog.complete(value)
    else settle(dialog)
    this.show()
    if (!keepsFocus) this.view.focus()
    return true
  }

  /** Asks the user for a value. The answer is null if they cancel. */
  prompt({ anchor, ...prompt }: Options<EditorPrompt>): Promise<string | null> {
    return new Promise(complete =>
      this.openDialog({
        ...prompt,
        ...this.place(anchor),
        kind: 'prompt',
        id: ++lastId,
        complete
      })
    )
  }

  showActions(actions: readonly EditorPanelAction[], detail?: string): void {
    this.openDialog({
      ...this.place(undefined),
      kind: 'actions',
      id: ++lastId,
      actions,
      detail
    })
  }

  showList({ anchor, ...list }: Options<EditorList>): void {
    this.openDialog({
      ...list,
      // Lists that the user goes through stay in the corner. One to choose from is at the caret.
      ...this.place(anchor === undefined && list.source ? null : anchor),
      kind: 'list',
      id: ++lastId
    })
  }

  /** Lets the user choose an item. The answer is its index, or null if they cancel. */
  choose(
    options: Pick<EditorList, 'title' | 'icon' | 'emptyMessage'> & {
      items: readonly Omit<EditorListItem, 'run'>[]
    },
    signal?: AbortSignal
  ): Promise<number | null> {
    return new Promise(resolve => {
      const cancel = () => this.closeDialog(null, { keepsFocus: true })
      signal?.addEventListener('abort', cancel)
      this.showList({
        ...options,
        closeOnSelect: true,
        items: options.items.map((item, index) => ({ ...item, run: () => resolve(index) })),
        dispose: () => {
          signal?.removeEventListener('abort', cancel)
          resolve(null)
        }
      })
    })
  }

  async runItem(item: EditorListItem): Promise<void> {
    const { dialog } = this
    try {
      const result = item.run?.()
      if (dialog?.kind === 'list' && dialog.closeOnSelect && this.dialog === dialog)
        this.closeDialog()
      await result
    } catch (error) {
      this.showError(error)
    }
  }

  // Messages

  showMessage(message: string, severity: EditorMessage['severity'] = 'info'): void {
    if (this.abort.signal.aborted) return
    const id = ++lastId
    this.messages = [...this.messages, { message, severity, id }].slice(-MOST_MESSAGES)
    // Problems stay until the user has seen them.
    if (severity === 'info') {
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        this.dismissMessage(id, false)
      }, MESSAGE_MS)
      this.timers.add(timer)
    }
    this.show()
  }

  showError(error: unknown, about?: string): void {
    const reason = error instanceof Error ? error.message : String(error)
    this.showMessage(about ? `${about}: ${reason}` : reason, 'error')
  }

  dismissMessage(id: number, focuses = true): void {
    const rest = this.messages.filter(message => message.id !== id)
    if (rest.length === this.messages.length) return
    this.messages = rest
    this.show()
    if (!focuses) return
    const { view, focused } = this
    if (!focused?.isConnected || focused === view.input.element) return view.focus()
    // A peek keeps its scroll position only if it moves the focus to its text itself.
    const target = focused.closest<HTMLElement>('[data-peek]') ?? focused
    target.focus({ preventScroll: true })
  }

  // Go to line

  async goToLine(): Promise<void> {
    const { view } = this
    const { model } = view
    const start = mainRange(model.selection).head
    const from = model.text.lineAt(start) + 1
    const { line, offset } = view.scrollPosition
    const value = await this.prompt({
      title: 'Go to line',
      description: `Type a line number between 1 and ${model.text.lines}, or line:column, +3, 50%.`,
      submit: 'Go',
      field: {
        name: 'line',
        value: String(from),
        validate: input =>
          lineTarget(model.text, input, from) === null ? 'Enter a valid line or position.' : null,
        // Shows the place while typing, and leaves the caret where it is.
        preview: input => {
          const position = lineTarget(model.text, input, from)
          if (position !== null) view.reveal(position)
        }
      },
      anchor: null
    })
    if (this.abort.signal.aborted) return
    const position = value === null ? null : lineTarget(model.text, value, from)
    if (position === null) return view.scrollToLine(line, offset)
    model.select(singleSelection(position))
    view.reveal(position)
    view.focus()
  }
}

/** Tells whoever waits for a dialog that it is gone. */
function settle(dialog: EditorDialog | null): void {
  if (dialog?.kind === 'prompt') dialog.complete(null)
  else if (dialog?.kind === 'list') dialog.dispose?.()
}

/**
 * Where input like `12`, `12:5`, `+3` or `50%` leads, or null if it is something else. Lines count
 * from 1, and relative ones from `from`.
 */
export function lineTarget(text: Text, input: string, from: number): number | null {
  const match = /^([+-])?(\d+)?(?::(\d+))?(%)?$/.exec(input.trim())
  if (!match || (!match[2] && !match[3])) return null
  const [, sign, number, column, percent] = match
  let line = number ? Number(number) : from
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(Number(column ?? 0))) return null
  const direction = sign === '-' ? -1 : 1
  if (number && percent)
    line = Math.round((text.lines * line * direction) / 100 + (sign ? from : 0))
  else if (number && sign) line = from + line * direction
  line = Math.max(1, Math.min(text.lines, line)) - 1
  return Math.min(text.lineEnd(line), text.lineStart(line) + Number(column ?? 0))
}
