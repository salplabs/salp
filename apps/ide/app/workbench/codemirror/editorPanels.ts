import { forEachDiagnostic, type Diagnostic } from '@codemirror/lint'
import type { LSPMessage } from '@salpland/codemirror-lsp'
import { Facet, StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state'
import {
  SearchQuery,
  findNext,
  findPrevious,
  getSearchQuery,
  search,
  setSearchQuery
} from '@codemirror/search'
import {
  Decoration,
  ViewPlugin,
  EditorView,
  type DecorationSet,
  type ViewUpdate
} from '@codemirror/view'

export type EditorPanelAction = {
  title: string
  /** The LSP code action kind, like `quickfix` or `refactor.extract`, which groups the menu. */
  kind?: string
  preferred?: boolean
  disabled?: string
  run: () => void
}
/** Document position for cursor-local overlays; `null` keeps the panel in the top stack. */
type EditorPanelAnchor = number | null
/** Pixel offset from the anchor position, so a panel can open at the pointer rather than the word start. */
type EditorPanelAnchorOffset = { dx: number; dy: number }
export type EditorPrompt = {
  kind: 'prompt'
  id: number
  title: string
  description: string
  submit: string
  field?: {
    name: string
    value: string
    validate?: (value: string) => string | null
    /** Called with each valid value while typing; undone by cancelling. */ preview?: (
      value: string
    ) => void
  }
  complete: (value: string | null) => void
  anchor: EditorPanelAnchor
  anchorOffset?: EditorPanelAnchorOffset
}
export type EditorActions = {
  kind: 'actions'
  id: number
  actions: readonly EditorPanelAction[]
  /** What the actions answer, like the diagnostic under the selection. */
  detail?: string
  anchor: EditorPanelAnchor
  anchorOffset?: EditorPanelAnchorOffset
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
export type EditorList = {
  kind: 'list'
  id: number
  title: string
  icon: string
  items: readonly EditorListItem[]
  emptyMessage: string
  closeOnSelect: boolean
  source?: 'references' | 'diagnostics'
  dispose?: () => void
  anchor: EditorPanelAnchor
  anchorOffset?: EditorPanelAnchorOffset
}

type EditorPanelMessage = LSPMessage & { id: number; expiresAt?: number }
type PanelState = {
  search: { focus: 'search' | 'replace'; request: number } | null
  dialog: EditorPrompt | EditorActions | EditorList | null
  messages: readonly EditorPanelMessage[]
}
type EditorDialog = NonNullable<PanelState['dialog']>

export function editorPanelIsAnchored(
  dialog: PanelState['dialog']
): dialog is EditorDialog & { anchor: number } {
  return dialog != null && typeof dialog.anchor === 'number'
}

// Last pointer press per editor; any key press afterwards means the action came from the keyboard.
const pointers = new WeakMap<EditorView, { x: number; y: number }>()
const trackPointer = EditorView.domEventHandlers({
  mousedown(event, view) {
    pointers.set(view, { x: event.clientX, y: event.clientY })
  },
  contextmenu(event, view) {
    pointers.set(view, { x: event.clientX, y: event.clientY })
  },
  keydown(_event, view) {
    pointers.delete(view)
  }
})

function selectionAnchor(view: EditorView): number {
  return view.state.selection.main.from
}

/** Anchor at the pointer when the action was started with the mouse, otherwise at the caret. */
function cursorAnchor(view: EditorView): {
  anchor: number
  anchorOffset?: EditorPanelAnchorOffset
} {
  const pointer = pointers.get(view)
  const pos = pointer ? view.posAtCoords(pointer, false) : null
  const coords = pos === null ? null : view.coordsAtPos(pos)
  if (!pointer || pos === null || !coords) return { anchor: selectionAnchor(view) }
  return {
    anchor: pos,
    anchorOffset: { dx: pointer.x - coords.left, dy: pointer.y - coords.bottom }
  }
}

function mapDialogAnchor(
  dialog: PanelState['dialog'],
  transaction: { docChanged: boolean; changes: { mapPos(pos: number, assoc?: number): number } }
): PanelState['dialog'] {
  if (!dialog || dialog.anchor == null || !transaction.docChanged) return dialog
  return { ...dialog, anchor: transaction.changes.mapPos(dialog.anchor, 1) }
}
export type EditorSearchModel = {
  query: SearchQuery
  focus: 'search' | 'replace'
  request: number
  readonly: boolean
  status: string
  error: boolean
  invalid: boolean
  disabled: boolean
}
export type EditorPanelsSnapshot = {
  view: EditorView
  search: EditorSearchModel | null
  dialog: PanelState['dialog']
  messages: readonly EditorPanelMessage[]
}

let requestId = 0
// Matches are recounted synchronously below this size and debounced above it.
const SYNC_COUNT_LIMIT = 200_000
const MESSAGE_TIMEOUT = 6000
function activeMessages(messages: readonly EditorPanelMessage[]): readonly EditorPanelMessage[] {
  const now = Date.now()
  const active = (message: EditorPanelMessage) =>
    message.expiresAt === undefined || message.expiresAt > now
  return messages.every(active) ? messages : messages.filter(active)
}
const setPanels = StateEffect.define<Partial<PanelState>>()
const panelState = StateField.define<PanelState>({
  create: () => ({ search: null, dialog: null, messages: [] }),
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setPanels)) value = { ...value, ...effect.value }
    }
    const dialog = mapDialogAnchor(value.dialog, transaction)
    if (dialog !== value.dialog) value = { ...value, dialog }
    const messages = activeMessages(value.messages)
    return messages === value.messages && dialog === value.dialog ? value : { ...value, messages }
  }
})
function disposeDialog(dialog: PanelState['dialog']) {
  if (dialog?.kind === 'prompt') dialog.complete(null)
  else if (dialog?.kind === 'list') dialog.dispose?.()
}
const listeners = Facet.define<(snapshot: EditorPanelsSnapshot | null) => void>()

/** Editor-owned state and decorations; the host renders the UI in the native shell. */
const panelsPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet = Decoration.none
    private matches: { from: number; to: number }[] = []
    private truncated = false
    private dialog: PanelState['dialog'] = null
    private diagnostics: EditorListItem[] = []
    private recount: ReturnType<typeof setTimeout> | undefined

    constructor(private view: EditorView) {
      if (isDiagnosticsList(view.state.field(panelState).dialog))
        this.diagnostics = diagnosticItems(view)
      this.count()
      this.publish()
    }

    update(update: ViewUpdate) {
      const before = update.startState.field(panelState)
      const after = update.state.field(panelState)
      if (before.dialog?.id !== after.dialog?.id) disposeDialog(before.dialog)
      const queryChanged = !getSearchQuery(update.startState).eq(getSearchQuery(update.state))
      // Diagnostics only change through effects or document mapping; focus and selection updates keep the list as is.
      const diagnosticsChanged =
        isDiagnosticsList(after.dialog) &&
        (before.dialog !== after.dialog ||
          update.docChanged ||
          update.transactions.some(tr => tr.effects.length > 0))
      if (diagnosticsChanged) this.diagnostics = diagnosticItems(this.view)
      if (after.search && (queryChanged || before.search === null)) this.count()
      else if (after.search && update.docChanged) {
        // Keep the previous counts aligned with the edit until a debounced recount replaces them.
        if (update.state.doc.length < SYNC_COUNT_LIMIT) this.count()
        else {
          this.matches = this.matches.map(match => ({
            from: update.changes.mapPos(match.from, 1),
            to: update.changes.mapPos(match.to, -1)
          }))
          this.scheduleCount()
        }
      }
      const anchored = editorPanelIsAnchored(after.dialog)
      if (
        before !== after ||
        diagnosticsChanged ||
        queryChanged ||
        ((after.search || anchored) &&
          (update.docChanged ||
            update.selectionSet ||
            update.viewportChanged ||
            update.state.readOnly !== update.startState.readOnly))
      ) {
        this.publish()
      }
    }

    private scheduleCount() {
      clearTimeout(this.recount)
      this.recount = setTimeout(() => {
        this.recount = undefined
        if (!this.view.state.field(panelState).search) return
        this.count()
        this.publish()
      }, 150)
    }

    private count() {
      clearTimeout(this.recount)
      this.matches = []
      this.truncated = false
      const state = this.view.state
      const query = getSearchQuery(state)
      if (!state.field(panelState).search || !query.valid) return
      const cursor = query.getCursor(state)
      for (let item = cursor.next(); !item.done; item = cursor.next()) {
        if (this.matches.length === 1000) {
          this.truncated = true
          break
        }
        this.matches.push(item.value)
      }
    }

    private publish() {
      const state = this.view.state
      const panels = state.field(panelState)
      this.dialog = panels.dialog
      let model: EditorSearchModel | null = null
      if (panels.search) {
        const query = getSearchQuery(state)
        const invalid = !!query.search && !query.valid
        const selected = state.selection.main
        const current = this.matches.findIndex(
          match => match.from === selected.from && match.to === selected.to
        )
        let status = ''
        if (invalid) status = 'Invalid expression'
        else if (query.search) {
          if (this.truncated) status = '1000+ matches'
          else if (!this.matches.length) status = 'No results'
          else if (current >= 0) status = `${current + 1} of ${this.matches.length}`
          else status = `${this.matches.length} match${this.matches.length === 1 ? '' : 'es'}`
        }
        model = {
          ...panels.search,
          query,
          readonly: state.readOnly,
          status,
          invalid,
          error: invalid || (!!query.search && !this.matches.length),
          disabled: !query.valid || !this.matches.length
        }
        // Decorate visible matches independently of CodeMirror's built-in panel.
        const ranges = new Map<string, ReturnType<Decoration['range']>>()
        if (query.valid) {
          for (const visible of this.view.visibleRanges) {
            const cursor = query.getCursor(
              state,
              Math.max(0, visible.from - 250),
              Math.min(state.doc.length, visible.to + 250)
            )
            for (let item = cursor.next(); !item.done; item = cursor.next()) {
              const { from, to } = item.value
              if (from === to) continue
              const active = selected.from === from && selected.to === to
              ranges.set(
                `${from}:${to}`,
                Decoration.mark({
                  class: active ? 'cm-searchMatch cm-searchMatch-selected' : 'cm-searchMatch'
                }).range(from, to)
              )
            }
          }
        }
        this.decorations = Decoration.set([...ranges.values()], true)
      } else this.decorations = Decoration.none
      const dialog = isDiagnosticsList(panels.dialog)
        ? { ...panels.dialog, items: this.diagnostics }
        : panels.dialog
      // A cached state restored with setState has not run the field's expiry check yet.
      const snapshot = {
        view: this.view,
        search: model,
        dialog,
        messages: activeMessages(panels.messages)
      }
      for (const notify of state.facet(listeners)) notify(snapshot)
    }

    destroy() {
      clearTimeout(this.recount)
      insets.delete(this.view)
      disposeDialog(this.dialog)
      for (const notify of this.view.state.facet(listeners)) notify(null)
    }
  },
  { decorations: plugin => plugin.decorations }
)

function isDiagnosticsList(dialog: PanelState['dialog']): dialog is EditorList {
  return dialog?.kind === 'list' && dialog.source === 'diagnostics'
}

// Height of the host's overlay stack, so scrolled-to targets land below it rather than underneath.
const insets = new WeakMap<EditorView, number>()
export function setEditorPanelsInset(view: EditorView, height: number): void {
  if (height > 0) insets.set(view, height)
  else insets.delete(view)
}

export function editorPanelsExtension(): Extension {
  return [
    search(),
    panelState,
    panelsPlugin,
    trackPointer,
    EditorView.scrollMargins.of(view => {
      const top = insets.get(view)
      // Never reserve more than half the editor, or tall lists would leave no room to reveal targets.
      return top ? { top: Math.min(top, view.scrollDOM.clientHeight / 2) } : null
    })
  ]
}
export function observeEditorPanels(
  notify: (snapshot: EditorPanelsSnapshot | null) => void
): Extension {
  return listeners.of(notify)
}

export function openEditorSearch(view: EditorView, replace = false): boolean {
  const current = getSearchQuery(view.state)
  const selection = view.state.selection.main
  // Shortcuts within an open panel should only move focus, keeping the edited query.
  const seedSelection = !view.state.field(panelState).search || view.hasFocus
  const text =
    !seedSelection || selection.empty
      ? ''
      : view.state.sliceDoc(selection.from, Math.min(selection.to, selection.from + 1000))
  const query = text
    ? new SearchQuery({
        ...current,
        search: current.literal ? text : text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n'),
        regexp: false
      })
    : current
  view.dispatch({
    effects: [
      setSearchQuery.of(query),
      setPanels.of({
        search: {
          focus: replace && !view.state.readOnly ? 'replace' : 'search',
          request: ++requestId
        }
      })
    ]
  })
  return true
}

export function closeEditorSearch(view: EditorView): boolean {
  if (!view.state.field(panelState, false)?.search) return false
  view.dispatch({ effects: setPanels.of({ search: null }) })
  view.focus()
  return true
}

export function navigateEditorSearch(view: EditorView, backwards = false): boolean {
  if (!getSearchQuery(view.state).valid) return openEditorSearch(view)
  const navigate = backwards ? findPrevious : findNext
  navigate(view)
  return true
}

export function closeEditorDialog(
  view: EditorView,
  value: string | null = null,
  source?: EditorList['source'],
  focus = true
): boolean {
  const dialog = view.state.field(panelState, false)?.dialog
  if (!dialog || (source && (dialog.kind !== 'list' || dialog.source !== source))) return false
  if (dialog.kind === 'prompt') dialog.complete(value)
  view.dispatch({ effects: setPanels.of({ dialog: null }) })
  if (focus) view.focus()
  return true
}

export function requestEditorPrompt(
  view: EditorView,
  prompt: Omit<EditorPrompt, 'kind' | 'id' | 'complete' | 'anchor'> & { anchor?: EditorPanelAnchor }
): Promise<string | null> {
  if (!view.state.field(panelState, false)) return Promise.resolve(null)
  const placed = prompt.anchor === undefined ? cursorAnchor(view) : { anchor: prompt.anchor }
  return new Promise(resolve => {
    view.dispatch({
      effects: setPanels.of({
        dialog: { ...prompt, kind: 'prompt', id: ++requestId, complete: resolve, ...placed }
      })
    })
  })
}

export function showEditorCodeActions(
  view: EditorView,
  actions: readonly EditorPanelAction[],
  options: { detail?: string; anchor?: EditorPanelAnchor } = {}
): void {
  const placed = options.anchor === undefined ? cursorAnchor(view) : { anchor: options.anchor }
  if (view.state.field(panelState, false))
    view.dispatch({
      effects: setPanels.of({
        dialog: { kind: 'actions', id: ++requestId, actions, detail: options.detail, ...placed }
      })
    })
}

export function runEditorSearchCommand(
  view: EditorView,
  command: (view: EditorView) => boolean
): boolean {
  if (!getSearchQuery(view.state).valid) return openEditorSearch(view)
  command(view)
  return true
}

export function showEditorList(
  view: EditorView,
  options: Omit<EditorList, 'kind' | 'id' | 'anchor'> & { anchor?: EditorPanelAnchor }
): boolean {
  if (!view.state.field(panelState, false)) {
    options.dispose?.()
    return false
  }
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    options.dispose?.()
  }
  // File-wide browse lists stay stacked; cursor-local pickers (definitions) follow the selection.
  const placed =
    options.anchor === undefined
      ? options.source === 'diagnostics' || options.source === 'references'
        ? { anchor: null }
        : cursorAnchor(view)
      : { anchor: options.anchor }
  view.dispatch({
    effects: setPanels.of({
      dialog: { ...options, dispose, kind: 'list', id: ++requestId, ...placed }
    })
  })
  return true
}

export function requestEditorChoice(
  view: EditorView,
  options: Pick<EditorList, 'title' | 'icon' | 'emptyMessage'> & {
    items: readonly Omit<EditorListItem, 'run'>[]
    anchor?: EditorPanelAnchor
  }
): Promise<number | null> {
  return new Promise(resolve => {
    showEditorList(view, {
      ...options,
      closeOnSelect: true,
      items: options.items.map((item, index) => ({ ...item, run: () => resolve(index) })),
      dispose: () => resolve(null)
    })
  })
}

export function runEditorListItem(view: EditorView, item: EditorListItem): void {
  const panel = view.state.field(panelState).dialog
  try {
    const result = item.run?.()
    if (
      panel?.kind === 'list' &&
      panel.closeOnSelect &&
      view.state.field(panelState).dialog === panel
    )
      closeEditorDialog(view)
    void Promise.resolve(result).catch(error =>
      showEditorMessage(view, {
        severity: 'error',
        message: error instanceof Error ? error.message : String(error)
      })
    )
  } catch (error) {
    showEditorMessage(view, {
      severity: 'error',
      message: error instanceof Error ? error.message : String(error)
    })
  }
}

export function showEditorMessage(view: EditorView, message: LSPMessage): void {
  const state = view.state.field(panelState, false)
  if (!state) return
  const id = ++requestId
  const expiresAt = message.severity === 'info' ? Date.now() + MESSAGE_TIMEOUT : undefined
  view.dispatch({
    effects: setPanels.of({
      messages: [...state.messages, { ...message, id, expiresAt }].slice(-5)
    })
  })
  // Information is transient; errors and warnings stay until dismissed.
  if (message.severity === 'info')
    setTimeout(() => dismissEditorMessage(view, id, false), MESSAGE_TIMEOUT)
}

export function dismissEditorMessage(view: EditorView, id: number, focus = true): void {
  const state = view.state.field(panelState, false)
  if (!state?.messages.some(message => message.id === id) || !view.dom.isConnected) return
  view.dispatch({
    effects: setPanels.of({ messages: state.messages.filter(message => message.id !== id) })
  })
  if (focus) view.focus()
}

// Lint keeps diagnostic objects across document mapping, so they key list rows.
const diagnosticKeys = new WeakMap<Diagnostic, number>()
function diagnosticKey(diagnostic: Diagnostic): number {
  let key = diagnosticKeys.get(diagnostic)
  if (key === undefined) diagnosticKeys.set(diagnostic, (key = ++requestId))
  return key
}

function diagnosticItems(view: EditorView): EditorListItem[] {
  const items: EditorListItem[] = []
  forEachDiagnostic(view.state, (diagnostic, from, to) => {
    const line = view.state.doc.lineAt(from)
    items.push({
      key: diagnosticKey(diagnostic),
      title: diagnostic.message,
      detail: [diagnostic.source, `Line ${line.number}, column ${from - line.from + 1}`]
        .filter(Boolean)
        .join(' · '),
      severity: diagnostic.severity,
      icon:
        diagnostic.severity === 'error'
          ? 'i-lucide-circle-x'
          : diagnostic.severity === 'warning'
            ? 'i-lucide-triangle-alert'
            : 'i-lucide-info',
      run: () => {
        view.dispatch({
          selection: { anchor: from, head: to },
          scrollIntoView: true,
          userEvent: 'select.diagnostic'
        })
        view.focus()
      },
      actions: diagnostic.actions?.map(action => ({
        title: action.name,
        run: () =>
          forEachDiagnostic(view.state, (current, currentFrom, currentTo) => {
            if (current === diagnostic) action.apply(view, currentFrom, currentTo)
          })
      }))
    })
  })
  return items
}

export function openEditorDiagnostics(view: EditorView): boolean {
  return showEditorList(view, {
    title: 'Diagnostics',
    icon: 'i-lucide-list-checks',
    emptyMessage: 'No diagnostics in this file.',
    source: 'diagnostics',
    items: [],
    closeOnSelect: false,
    anchor: null
  })
}

/** Preserve CodeMirror's absolute, relative, percentage and column input syntax. */
export function editorLineTarget(
  state: EditorState,
  input: string,
  originLine = state.doc.lineAt(state.selection.main.head).number
): number | null {
  const match = /^([+-])?(\d+)?(?::(\d+))?(%)?$/.exec(input.trim())
  if (!match || (!match[2] && !match[3])) return null
  const [, sign, number, column, percent] = match
  let line = number ? Number(number) : originLine
  if (!Number.isSafeInteger(line) || (column && !Number.isSafeInteger(Number(column)))) return null
  if (number && percent)
    line = Math.round(
      state.doc.lines *
        ((line / 100) * (sign === '-' ? -1 : 1) + (sign ? originLine / state.doc.lines : 0))
    )
  else if (number && sign) line = originLine + line * (sign === '-' ? -1 : 1)
  const target = state.doc.line(Math.max(1, Math.min(state.doc.lines, line)))
  return target.from + Math.max(0, Math.min(Number(column ?? 0), target.length))
}

export function openEditorGotoLine(view: EditorView): boolean {
  const originLine = view.state.doc.lineAt(view.state.selection.main.head).number
  const origin = view.state.selection.main.head
  const lines = view.state.doc.lines
  void requestEditorPrompt(view, {
    title: 'Go to line',
    description: `Type a line number between 1 and ${lines}, or line:column, +3, 50%.`,
    submit: 'Go',
    field: {
      name: 'line',
      value: String(originLine),
      validate: value =>
        editorLineTarget(view.state, value, originLine) === null
          ? 'Enter a valid line or position.'
          : null,
      // Reveal the target while typing without moving the caret, as VS Code does.
      preview: value => {
        const position = editorLineTarget(view.state, value, originLine)
        if (position !== null)
          view.dispatch({ effects: EditorView.scrollIntoView(position, { y: 'center' }) })
      }
    },
    anchor: null
  }).then(value => {
    const position = value === null ? origin : editorLineTarget(view.state, value, originLine)
    if (position === null) return
    if (value === null) {
      view.dispatch({ effects: EditorView.scrollIntoView(position, { y: 'center' }) })
      return
    }
    view.dispatch({
      selection: { anchor: position },
      effects: EditorView.scrollIntoView(position, { y: 'center' }),
      userEvent: 'select.gotoLine'
    })
    view.focus()
  })
  return true
}
