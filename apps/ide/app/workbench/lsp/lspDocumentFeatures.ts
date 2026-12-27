import { requestEditorPrompt, showEditorCodeActions } from '../codemirror/editorPanels'
import { LSPPlugin, serverDiagnosticsAt, type LSPClient } from '@salpland/codemirror-lsp'
import type {
  CodeAction as LspCodeAction,
  Command as LspCommand,
  Diagnostic as LspDiagnostic,
  Position as LspPosition,
  Range as LspRange,
  TextEdit as LspTextEdit
} from 'vscode-languageserver-protocol'
import {
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Text
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
  keymap,
  type KeyBinding
} from '@codemirror/view'

type LspTextDocumentEdit = {
  textDocument: { uri: string; version?: number | null }
  edits: LspTextEdit[]
}

type LspRenameFile = {
  kind: 'rename'
  oldUri: string
  newUri: string
  options?: { overwrite?: boolean; ignoreIfExists?: boolean }
}

type LspCreateFile = {
  kind: 'create'
  uri: string
  options?: { overwrite?: boolean; ignoreIfExists?: boolean }
}

type LspDeleteFile = {
  kind: 'delete'
  uri: string
  options?: { recursive?: boolean; ignoreIfNotExists?: boolean }
}

type LspDocumentLink = {
  range: LspRange
  target?: string
  tooltip?: string
}

type LspWorkspaceEdit = {
  changes?: Record<string, LspTextEdit[]>
  documentChanges?: Array<LspTextDocumentEdit | LspRenameFile | LspCreateFile | LspDeleteFile>
}

type LinkRecord = {
  from: number
  to: number
  target: string
  tooltip?: string
}

type LinkState = {
  decorations: DecorationSet
  links: readonly LinkRecord[]
}

const setLinkState = StateEffect.define<LinkState>()

const documentLinkState = StateField.define<LinkState>({
  create: () => ({ decorations: Decoration.none, links: [] }),
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setLinkState)) {
        return effect.value
      }
    }
    if (!transaction.docChanged) return value
    return {
      decorations: value.decorations.map(transaction.changes),
      links: value.links
        .map(link => ({
          ...link,
          from: transaction.changes.mapPos(link.from, 1),
          to: transaction.changes.mapPos(link.to, -1)
        }))
        .filter(link => link.to > link.from)
    }
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations)
})

/** Themes set `editor.link`; the accent color is the default. */
const linkColor = 'var(--salp-editor-link, var(--salp-accent, #f97316))'

/**
 * Links keep their syntax color and get a thin, translucent underline set
 * below the descenders. Hovering strengthens it; with Ctrl/Cmd held, the
 * gesture that opens a link, it turns solid and the cursor becomes a pointer.
 */
const documentLinkTheme = EditorView.theme({
  '.cm-salp-document-link': {
    textDecorationLine: 'underline',
    textDecorationStyle: 'solid',
    textDecorationThickness: '1px',
    textDecorationColor: `color-mix(in oklab, ${linkColor} 45%, transparent)`,
    textUnderlineOffset: '3px',
    textDecorationSkipInk: 'auto',
    transition: 'text-decoration-color 120ms'
  },
  '.cm-salp-document-link:hover': {
    textDecorationColor: `color-mix(in oklab, ${linkColor} 75%, transparent)`
  },
  '&.cm-salp-link-modifier .cm-salp-document-link:hover': {
    cursor: 'pointer',
    textDecorationColor: linkColor,
    textDecorationThickness: '2px'
  }
})

const LINK_MODIFIER_CLASS = 'cm-salp-link-modifier'

function setLinkModifier(view: EditorView, event: KeyboardEvent | MouseEvent) {
  view.dom.classList.toggle(LINK_MODIFIER_CLASS, (event.metaKey || event.ctrlKey) && !event.altKey)
}

/** Tracks the Ctrl/Cmd modifier while the pointer or focus is on the editor. */
const documentLinkModifier = EditorView.domEventHandlers({
  keydown: (event, view) => setLinkModifier(view, event),
  keyup: (event, view) => setLinkModifier(view, event),
  mousemove: (event, view) => setLinkModifier(view, event),
  mouseleave: (_event, view) => view.dom.classList.remove(LINK_MODIFIER_CLASS),
  blur: (_event, view) => view.dom.classList.remove(LINK_MODIFIER_CLASS)
})

/**
 * Follows the modifier while focus is elsewhere, so releasing Ctrl/Cmd over an
 * unfocused editor clears the flag instead of leaving links styled as openable.
 */
const documentLinkModifierWatcher = ViewPlugin.fromClass(
  class {
    private readonly document: Document
    private readonly onKey = (event: KeyboardEvent) => setLinkModifier(this.view, event)
    private readonly onWindowBlur = () => this.view.dom.classList.remove(LINK_MODIFIER_CLASS)

    constructor(private readonly view: EditorView) {
      this.document = view.dom.ownerDocument
      this.document.addEventListener('keydown', this.onKey, true)
      this.document.addEventListener('keyup', this.onKey, true)
      this.document.defaultView?.addEventListener('blur', this.onWindowBlur)
    }

    destroy() {
      this.document.removeEventListener('keydown', this.onKey, true)
      this.document.removeEventListener('keyup', this.onKey, true)
      this.document.defaultView?.removeEventListener('blur', this.onWindowBlur)
      this.view.dom.classList.remove(LINK_MODIFIER_CLASS)
    }
  }
)

function buildLinkState(
  view: EditorView,
  links: readonly LspDocumentLink[],
  mapping?: { mapPosition(uri: string, position: LspPosition): number }
): LinkState {
  const builder = new RangeSetBuilder<Decoration>()
  const records: LinkRecord[] = []
  const plugin = LSPPlugin.get(view)
  if (!plugin) {
    return { decorations: Decoration.none, links: [] }
  }

  for (const link of links) {
    if (!link.target) continue
    const from = mapping
      ? mapping.mapPosition(plugin.uri, link.range.start)
      : plugin.fromPosition(link.range.start)
    const to = mapping
      ? mapping.mapPosition(plugin.uri, link.range.end)
      : plugin.fromPosition(link.range.end)
    if (from < 0 || to <= from || to > view.state.doc.length) continue
    records.push({ from, to, target: link.target, tooltip: link.tooltip })
  }
  records.sort((left, right) => left.from - right.from || left.to - right.to)
  for (const link of records) {
    builder.add(
      link.from,
      link.to,
      Decoration.mark({
        class: 'cm-salp-document-link',
        attributes: link.tooltip ? { title: link.tooltip } : undefined
      })
    )
  }
  return { decorations: builder.finish(), links: records }
}

function linkAt(view: EditorView, position: number): LinkRecord | undefined {
  return view.state
    .field(documentLinkState, false)
    ?.links.find(link => position >= link.from && position < link.to)
}

const documentLinkPlugin = ViewPlugin.fromClass(
  class {
    private requestNumber = 0
    private destroyed = false
    private refreshTimer: ReturnType<typeof setTimeout> | null = null
    private activeRequest: { client: LSPClient; params: object } | null = null

    constructor(readonly view: EditorView) {
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = null
        void this.refresh()
      }, 650)
    }

    update(update: ViewUpdate) {
      // The server returns links for the whole document, so scrolling cannot
      // change the result. Coalesce document edits as well: link extraction is a
      // project-aware request and should not compete with the edit itself.
      if (update.docChanged) {
        this.requestNumber++
        this.cancelActiveRequest()
        if (this.refreshTimer !== null) clearTimeout(this.refreshTimer)
        this.refreshTimer = setTimeout(() => {
          this.refreshTimer = null
          void this.refresh()
        }, 500)
      }
    }

    private cancelActiveRequest() {
      if (!this.activeRequest) return
      this.activeRequest.client.cancelRequest(this.activeRequest.params)
      this.activeRequest = null
    }

    private async refresh() {
      if (this.destroyed) return
      const plugin = LSPPlugin.get(this.view)
      if (!plugin) {
        this.view.dispatch({
          effects: setLinkState.of({ decorations: Decoration.none, links: [] })
        })
        return
      }
      const requestNumber = ++this.requestNumber
      const isCurrent = () =>
        !this.destroyed &&
        requestNumber === this.requestNumber &&
        LSPPlugin.get(this.view) === plugin
      const request = { client: plugin.client, params: { textDocument: { uri: plugin.uri } } }
      try {
        await plugin.client.initializing
        if (!isCurrent()) return
        if (!plugin.client.serverCapabilities?.documentLinkProvider) {
          this.view.dispatch({
            effects: setLinkState.of({ decorations: Decoration.none, links: [] })
          })
          return
        }
        plugin.client.sync()
        const linkState = await plugin.client.withMapping(async mapping => {
          if (!isCurrent()) return null
          this.activeRequest = request
          const response = await plugin.client.request<
            { textDocument: { uri: string } },
            LspDocumentLink[] | null
          >('textDocument/documentLink', request.params)
          // Do not map stale server positions into a changed or replaced view.
          if (!isCurrent()) return null
          return buildLinkState(this.view, response ?? [], mapping)
        })
        if (isCurrent() && linkState) this.view.dispatch({ effects: setLinkState.of(linkState) })
      } catch (error) {
        if (isCurrent()) {
          plugin.reportError('Document link request failed', error, { nonBlocking: true })
        }
      } finally {
        // An older response must not discard the newer request's cancel handle.
        if (this.activeRequest === request) this.activeRequest = null
      }
    }

    destroy() {
      this.destroyed = true
      this.requestNumber++
      this.cancelActiveRequest()
      if (this.refreshTimer !== null) clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
  }
)

const documentLinkClick = EditorView.domEventHandlers({
  mousedown(event, view) {
    // Prefer links over go-to-definition for the same Ctrl/Cmd-click gesture.
    if (event.button !== 0 || !(event.metaKey || event.ctrlKey) || event.altKey) return false
    const position = view.posAtCoords({ x: event.clientX, y: event.clientY })
    if (position == null) return false
    const link = linkAt(view, position)
    const plugin = link && LSPPlugin.get(view)
    if (!link || !plugin) return false
    event.preventDefault()
    void plugin.client.workspace.displayFile(link.target)
    return true
  }
})

/** Install clickable LSP document links for an editor. */
export function salpDocumentLinks(): Extension {
  return [
    documentLinkState,
    documentLinkTheme,
    documentLinkPlugin,
    documentLinkModifier,
    documentLinkModifierWatcher,
    documentLinkClick
  ]
}

function codeActionRange(view: EditorView, plugin: LSPPlugin): LspRange {
  const selection = view.state.selection.main
  return {
    start: plugin.toPosition(selection.from),
    end: plugin.toPosition(selection.to)
  }
}

function offsetAt(doc: Text, position: LspPosition): number {
  if (position.line >= doc.lines) return doc.length
  return Math.min(doc.line(position.line + 1).from + position.character, doc.length)
}

function mapPosition(
  mapping: {
    mapPosition: (uri: string, position: LspPosition) => number
    getMapping?: (uri: string) => unknown
  },
  uri: string,
  position: LspPosition,
  doc: Text
): number {
  // Newly loaded files are not present in a mapping created before
  // requestFile() opened them. Their server positions are already relative to
  // the loaded document, so map them directly.
  if (mapping.getMapping && !mapping.getMapping(uri)) {
    return offsetAt(doc, position)
  }
  return mapping.mapPosition(uri, position)
}

async function prepareTextEdits(
  client: LSPClient,
  mapping: {
    mapPosition: (uri: string, position: LspPosition) => number
    getMapping?: (uri: string) => unknown
  },
  uri: string,
  edits: readonly LspTextEdit[],
  userEvent: string,
  version?: number | null
): Promise<{
  uri: string
  update: { changes: { from: number; to: number; insert: string }[]; userEvent: string }
  isCurrent: () => boolean
} | null> {
  if (edits.length === 0) return null
  const file = await client.workspace.requestFile(uri)
  if (!file) return null
  const syncedDoc = file.doc
  const isCurrent = () =>
    version == null ||
    (client.workspace.getFile(uri) === file &&
      file.version === version &&
      (!file.currentDoc || file.currentDoc.eq(syncedDoc)) &&
      (file.getViews?.() ?? [file.getView()]).every(view => !view || view.state.doc.eq(syncedDoc)))
  if (!isCurrent()) return null
  // Mapping projects server positions through pending local edits. Bounds
  // must therefore use the current editor, not the synchronized snapshot.
  const currentLength = file.getView?.()?.state.doc.length ?? file.doc.length
  const changes = edits
    .map(textEdit => ({
      from: mapPosition(mapping, uri, textEdit.range.start, syncedDoc),
      to: mapPosition(mapping, uri, textEdit.range.end, syncedDoc),
      insert: textEdit.newText
    }))
    .sort((left, right) => right.from - left.from || right.to - left.to)
  let previousFrom = currentLength
  if (
    changes.some(change => {
      const invalid =
        change.from < 0 ||
        change.to < change.from ||
        change.to > currentLength ||
        change.to > previousFrom
      previousFrom = change.from
      return invalid
    })
  ) {
    return null
  }
  return { uri, update: { changes, userEvent }, isCurrent }
}

type WorkspaceResourceOperations = {
  whenFilesUpdated?: () => Promise<void>
  renameFile?: (oldUri: string, newUri: string) => Promise<boolean> | boolean
  createFile?: (uri: string, options?: LspCreateFile['options']) => Promise<boolean> | boolean
  deleteFile?: (uri: string, options?: LspDeleteFile['options']) => Promise<boolean> | boolean
}

/** Apply text and resource operations returned in an LSP workspace edit. */
export function applyWorkspaceEdit(
  client: LSPClient,
  edit: LspWorkspaceEdit,
  userEvent = 'codeAction'
): Promise<boolean> {
  return client.withMapping(async mapping => {
    type Prepared = NonNullable<Awaited<ReturnType<typeof prepareTextEdits>>>
    // Bound concurrent file loads and serialize repeated URIs to avoid duplicate opens.
    const groups = new Map<
      string,
      Array<{
        index: number
        edits: readonly LspTextEdit[]
        version: number | null | undefined
      }>
    >()
    let count = 0
    const queue = (uri: string, edits: readonly LspTextEdit[], version?: number | null) => {
      const group = groups.get(uri) ?? []
      group.push({ index: count++, edits, version })
      groups.set(uri, group)
    }
    for (const [uri, edits] of Object.entries(edit.changes ?? {})) queue(uri, edits)
    for (const change of edit.documentChanges ?? []) {
      if ('textDocument' in change)
        queue(change.textDocument.uri, change.edits, change.textDocument.version)
    }
    const prepareResults: Array<{ update: Prepared | null; required: boolean }> = new Array(count)
    const pending = [...groups.entries()]
    let nextGroup = 0
    await Promise.all(
      Array.from({ length: Math.min(8, pending.length) }, async () => {
        while (nextGroup < pending.length) {
          const [uri, group] = pending[nextGroup++]!
          for (const { index, edits, version } of group) {
            const update = await prepareTextEdits(client, mapping, uri, edits, userEvent, version)
            prepareResults[index] = { update, required: edits.length > 0 }
          }
        }
      })
    )
    const prepared: Prepared[] = []
    for (const result of prepareResults) {
      // Fail closed: any required prepare miss aborts before the first mutate.
      if (result.required && !result.update) return false
      if (result.update) prepared.push(result.update)
    }
    if (prepared.some(item => !item.isCurrent())) return false

    // Preflight every edit before the first dispatch. Invalid overlapping
    // edits or an unavailable document therefore cannot partially mutate a
    // multi-file change (LSP's textOnlyTransactional failure mode).
    let applied = false
    for (const item of prepared) {
      client.workspace.updateFile(item.uri, item.update)
      applied = true
    }
    if (applied) client.sync()

    // Create/rename/delete stay sequential after text prepares succeed.
    const workspace = client.workspace as typeof client.workspace & WorkspaceResourceOperations
    // A file that moves next must take its edits along.
    await workspace.whenFilesUpdated?.()
    for (const change of edit.documentChanges ?? []) {
      if (!('kind' in change)) continue
      const result =
        change.kind === 'rename' && workspace.renameFile
          ? await workspace.renameFile(change.oldUri, change.newUri)
          : change.kind === 'create' && workspace.createFile
            ? await workspace.createFile(change.uri, change.options)
            : change.kind === 'delete' && workspace.deleteFile
              ? await workspace.deleteFile(change.uri, change.options)
              : false
      if (!result) return false
      applied = true
    }
    return applied
  })
}

async function requestRename(view: EditorView, cursor: number, newName: string): Promise<void> {
  const plugin = LSPPlugin.get(view)
  if (!plugin) return
  plugin.client.sync()
  try {
    const edit = await plugin.client.request<
      { textDocument: { uri: string }; position: LspPosition; newName: string },
      LspWorkspaceEdit | null
    >('textDocument/rename', {
      textDocument: { uri: plugin.uri },
      position: plugin.toPosition(cursor),
      newName
    })
    if (edit && (await confirmWorkspaceEdit(view, edit))) {
      if (!(await applyWorkspaceEdit(plugin.client, edit, 'rename')))
        throw new Error('The rename could not be applied.')
    }
  } catch (error) {
    plugin.reportError('Rename request failed', error)
  }
}

/** Point the files that name `oldUri` by path at `newUri`, ahead of moving it there. */
export async function updateFileReferences(
  client: LSPClient,
  oldUri: string,
  newUri: string
): Promise<void> {
  client.sync()
  const edit = await client.request<
    { files: { oldUri: string; newUri: string }[] },
    LspWorkspaceEdit | null
  >('workspace/willRenameFiles', { files: [{ oldUri, newUri }] })
  if (edit && !(await applyWorkspaceEdit(client, edit, 'rename')))
    throw new Error('A file that names it could not be edited.')
}

function workspaceEditSummary(edit: LspWorkspaceEdit): { files: number; resources: number } {
  const files = new Set(Object.keys(edit.changes ?? {}))
  let resources = 0
  for (const change of edit.documentChanges ?? []) {
    if ('textDocument' in change) files.add(change.textDocument.uri)
    else resources++
  }
  return { files: files.size, resources }
}

async function confirmWorkspaceEdit(view: EditorView, edit: LspWorkspaceEdit): Promise<boolean> {
  const summary = workspaceEditSummary(edit)
  if (summary.files <= 1 && summary.resources === 0) return true
  const result = await requestEditorPrompt(view, {
    title: 'Apply rename',
    description:
      `Update ${summary.files} file${summary.files === 1 ? '' : 's'}` +
      (summary.resources
        ? ` and ${summary.resources} resource operation${summary.resources === 1 ? '' : 's'}`
        : ''),
    submit: 'Apply rename',
    anchor: null
  })
  return result !== null
}

type PreparedRename = { from: number; to: number; placeholder: string; fallback?: boolean }

export async function prepareSalpRename(
  view: EditorView,
  plugin: LSPPlugin,
  cursor = view.state.selection.main.head
): Promise<PreparedRename | null> {
  const word = view.state.wordAt(cursor)
  const fallback = word && {
    from: word.from,
    to: word.to,
    placeholder: view.state.sliceDoc(word.from, word.to),
    fallback: true
  }
  const capability = plugin.client.serverCapabilities?.renameProvider
  if (typeof capability !== 'object' || !capability?.prepareProvider) return fallback
  plugin.client.sync()
  return plugin.client.withMapping(async mapping => {
    const params = {
      textDocument: { uri: plugin.uri },
      position: plugin.toPosition(cursor)
    }
    const response = await plugin.client.request<
      typeof params,
      LspRange | { range: LspRange; placeholder: string } | { defaultBehavior: boolean } | null
    >('textDocument/prepareRename', params)
    if (!response) return null
    if ('defaultBehavior' in response) return fallback
    const range = 'range' in response ? response.range : response
    const from = mapping.mapPosition(plugin.uri, range.start)
    const to = mapping.mapPosition(plugin.uri, range.end)
    if (from < 0 || to <= from || to > view.state.doc.length) return null
    return {
      from,
      to,
      placeholder: 'placeholder' in response ? response.placeholder : view.state.sliceDoc(from, to)
    }
  })
}

async function openRenameDialog(view: EditorView, plugin: LSPPlugin): Promise<void> {
  try {
    const { doc, selection } = view.state
    const stale = () =>
      plugin.reportError(
        'The symbol changed. Start the rename again.',
        new Error('Stale rename target')
      )
    const prepared = await prepareSalpRename(view, plugin)
    if (LSPPlugin.get(view) !== plugin) return
    if (doc !== view.state.doc) return stale()
    if (!prepared) {
      plugin.reportError(
        'Rename is not available here',
        new Error('The server rejected this position')
      )
      return
    }
    const { from, to } = prepared
    const cursor = Math.max(from, Math.min(to, selection.main.head))
    plugin.client.sync()
    await plugin.client.withMapping(async mapping => {
      const value = await requestEditorPrompt(view, {
        title: 'Rename symbol',
        description: 'Enter a new name for this symbol.',
        submit: 'Rename',
        field: { name: 'name', value: prepared.placeholder },
        anchor: prepared.from
      })
      if (!value || value === prepared.placeholder) return
      // A split pane can move the selection or replace the symbol while the prompt is open.
      if (LSPPlugin.get(view) !== plugin) return
      if (doc === view.state.doc) return requestRename(view, cursor, value)
      if (prepared.fallback) return stale()
      const start = mapping.mapPos(plugin.uri, from, 1)
      const end = mapping.mapPos(plugin.uri, to, -1)
      const target = start + (cursor - from)
      const current = view.state.doc
      // Only the server knows whether a suffix like ".other" extends a translation key.
      const symbol =
        end - start === to - from && current.sliceString(start, end) === doc.sliceString(from, to)
          ? await prepareSalpRename(view, plugin, target)
          : null
      if (LSPPlugin.get(view) !== plugin) return
      if (
        current !== view.state.doc ||
        symbol?.from !== start ||
        symbol.fallback ||
        symbol.to !== end ||
        symbol.placeholder !== prepared.placeholder
      )
        return stale()
      await requestRename(view, target, value)
    })
  } catch (error) {
    if (LSPPlugin.get(view) === plugin) plugin.reportError('Prepare rename failed', error)
  }
}

/** F2 rename with support for text edits plus function-file moves. */
export function runSalpRename(view: EditorView): boolean {
  const plugin = LSPPlugin.get(view)
  if (!plugin || plugin.client.serverCapabilities?.renameProvider === false) return false
  void openRenameDialog(view, plugin)
  return true
}

export const salpRenameKeymap: readonly KeyBinding[] = [
  {
    key: 'F2',
    run: runSalpRename,
    preventDefault: true
  }
]

type CodeActionOrCommand = LspCodeAction | LspCommand

function isCommand(value: CodeActionOrCommand): value is LspCommand {
  return typeof value.command === 'string'
}

export async function executeSalpCodeAction(
  view: EditorView,
  plugin: LSPPlugin,
  candidate: CodeActionOrCommand
): Promise<boolean> {
  let action = candidate
  const provider = plugin.client.serverCapabilities?.codeActionProvider
  if (
    !isCommand(action) &&
    action.data != null &&
    !action.edit &&
    !action.command &&
    typeof provider === 'object' &&
    provider.resolveProvider
  ) {
    action = await plugin.client.request<LspCodeAction, LspCodeAction>('codeAction/resolve', action)
  }
  if (isCommand(action)) {
    await plugin.client.request('workspace/executeCommand', action)
    return true
  }
  if (action.disabled) return false
  let applied = false
  if (action.edit) {
    applied = await applyWorkspaceEdit(plugin.client, action.edit as LspWorkspaceEdit, 'codeAction')
    if (!applied) return false
  }
  if (action.command) {
    await plugin.client.request('workspace/executeCommand', action.command)
    applied = true
  }
  return applied
}

function showCodeActionPicker(
  view: EditorView,
  plugin: LSPPlugin,
  actions: readonly CodeActionOrCommand[],
  detail: string | undefined
) {
  showEditorCodeActions(
    view,
    actions.map(action => ({
      title: action.title,
      kind: isCommand(action) ? undefined : action.kind,
      preferred: !isCommand(action) && action.isPreferred,
      disabled: !isCommand(action) && action.disabled ? action.disabled.reason : undefined,
      run: () => {
        void executeSalpCodeAction(view, plugin, action)
          .then(applied => {
            if (!applied) throw new Error('The code action could not be applied.')
          })
          .catch(error => plugin.reportError('Code action failed', error))
      }
    })),
    { detail }
  )
}

/** Select a diagnostic's range and offer its code actions. */
export function runSalpQuickFix(view: EditorView, from: number, to: number): void {
  view.dispatch({ selection: { anchor: from, head: to } })
  runSalpCodeAction(view, { reportEmpty: true })
}

/** Request code actions at the current selection and present a picker. */
export function runSalpCodeAction(
  view: EditorView,
  options: { reportEmpty?: boolean } = {}
): boolean {
  const plugin = LSPPlugin.get(view)
  if (!plugin || !plugin.client.serverCapabilities?.codeActionProvider) {
    return false
  }
  plugin.client.sync()
  const { from, to } = view.state.selection.main
  const diagnostics = [...serverDiagnosticsAt(view, from, to)]
  void plugin.client
    .request<
      {
        textDocument: { uri: string }
        range: LspRange
        context: { diagnostics: LspDiagnostic[] }
      },
      Array<LspCodeAction> | null
    >('textDocument/codeAction', {
      textDocument: { uri: plugin.uri },
      range: codeActionRange(view, plugin),
      context: { diagnostics }
    })
    .then(response => {
      // The menu has its own Format; the server's source action carries no edit of its own.
      const actions = (response ?? []).filter(
        action => isCommand(action) || !action.kind?.startsWith('source.format')
      )
      const message = diagnostics[0]?.message
      const detail = typeof message === 'string' ? message : message?.value
      if (!actions.length) {
        if (options.reportEmpty) showCodeActionPicker(view, plugin, [], detail)
        return
      }
      // Preferred first, the server's order otherwise.
      const ordered = actions.sort(
        (left, right) =>
          Number(!isCommand(right) && !!right.isPreferred) -
          Number(!isCommand(left) && !!left.isPreferred)
      )
      showCodeActionPicker(view, plugin, ordered, detail)
    })
    .catch(error => plugin.reportError('Code action request failed', error))
  return true
}

/** Mod-. mirrors the standard quick-fix shortcut in the IDE. */
export const salpCodeActionKeymap: readonly KeyBinding[] = [
  {
    key: 'Mod-.',
    run: view => runSalpCodeAction(view),
    preventDefault: true
  }
]

export function salpCodeActionExtension(): Extension {
  return keymap.of(salpCodeActionKeymap)
}
