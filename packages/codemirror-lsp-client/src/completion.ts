import type * as lsp from 'vscode-languageserver-protocol'
import {
  EditorState,
  Facet,
  Prec,
  StateField,
  type ChangeDesc,
  type Extension,
  type ChangeSpec,
  type Text
} from '@codemirror/state'
import { EditorView, ViewPlugin, keymap, type Command, type ViewUpdate } from '@codemirror/view'
import {
  CompletionContext,
  autocompletion,
  insertCompletionText,
  pickedCompletion,
  completionStatus,
  closeCompletion,
  acceptCompletion,
  moveCompletionSelection,
  startCompletion,
  type CompletionSource,
  type Completion,
  type CompletionResult
} from '@codemirror/autocomplete'
import { LSPPlugin } from './plugin'
import { fromPositionChecked } from './pos'
import { isTransientLspError } from './errors'
import { renderDocumentation } from './documentation'
import {
  managesCompletionDocumentation,
  type CompletionDocumentation
} from './completionDocumentation'
import { snippetSessions, snippetTransactionSpec } from './snippet'

/// Register the [language server completion
/// source](#lsp-client.serverCompletionSource) as an autocompletion
/// source.
export function serverCompletion(
  config: {
    /// By default, the completion source that asks the language server
    /// for completions is added as a regular source, in addition to any
    /// other sources. Set this to true to make it replace all
    /// completion sources.
    override?: boolean
    /// Set a custom
    /// [`validFor`](#autocomplete.CompletionResult.validFor) expression
    /// to use in the completion results. By default, the library uses an
    /// expression that accepts word characters, optionally prefixed by
    /// any non-word prefixes found in the results.
    validFor?: RegExp
  } = {}
): Extension {
  let result: Extension[]
  if (config.override) {
    result = [
      autocompletion({
        override: [serverCompletionSource],
        defaultKeymap: false,
        interactionDelay: 0
      })
    ]
  } else {
    let data = [{ autocomplete: serverCompletionSource }]
    result = [
      autocompletion({ defaultKeymap: false, interactionDelay: 0 }),
      EditorState.languageData.of(() => data)
    ]
  }
  result.push(
    stableServerCompletionKeymap,
    completionSessionLifecycle(() => {}, true),
    completionEdits,
    snippetSessions()
  )
  if (config.validFor) result.push(completionConfig.of({ validFor: config.validFor }))
  return result
}

/** Whether CodeMirror is refreshing an existing, still-visible completion popup. */
export function hasPendingCompletionTooltip(view: EditorView): boolean {
  return (
    completionStatus(view.state) === 'pending' &&
    view.dom.querySelector('.cm-tooltip-autocomplete') != null
  )
}

function keepPendingTooltipOwned(command: Command): Command {
  return view => command(view) || hasPendingCompletionTooltip(view)
}

// Package-level consumers get the same immediate, high-precedence completion
// controls as the Salp adapter. A disabled popup keeps keyboard ownership while
// its replacement request is running, instead of leaking keys into the editor.
const stableServerCompletionKeymap = Prec.highest(
  keymap.of([
    { key: 'Ctrl-Space', run: startCompletion, preventDefault: true },
    { key: 'ArrowDown', run: keepPendingTooltipOwned(moveCompletionSelection(true)) },
    { key: 'ArrowUp', run: keepPendingTooltipOwned(moveCompletionSelection(false)) },
    { key: 'PageDown', run: keepPendingTooltipOwned(moveCompletionSelection(true, 'page')) },
    { key: 'PageUp', run: keepPendingTooltipOwned(moveCompletionSelection(false, 'page')) },
    { key: 'Enter', run: keepPendingTooltipOwned(acceptCompletion) },
    { key: 'Tab', run: keepPendingTooltipOwned(acceptCompletion) },
    { key: 'Escape', run: closeCompletion }
  ])
)

const completionConfig = Facet.define<{ validFor: RegExp }, { validFor: RegExp | null }>({
  combine: results => (results.length ? results[0]! : { validFor: null })
})

type CompletionRequest = {
  params?: lsp.CompletionParams
  cancelled: boolean
  settled: boolean
}

function cancelCompletionRequest(plugin: LSPPlugin, request: CompletionRequest): void {
  if (request.cancelled || request.settled) return
  request.cancelled = true
  if (completionRequests.get(plugin) === request) completionRequests.delete(plugin)
  if (request.params) plugin.client.cancelRequest(request.params)
}

function cancelPendingCompletionRequest(plugin: LSPPlugin): void {
  const request = completionRequests.get(plugin)
  if (request) cancelCompletionRequest(plugin, request)
}

function getCompletions(
  plugin: LSPPlugin,
  pos: number,
  context: lsp.CompletionContext,
  request: CompletionRequest,
  abort?: CompletionContext
) {
  if (
    abort?.aborted ||
    request.cancelled ||
    plugin.client.hasCapability('completionProvider') === false
  ) {
    return Promise.resolve(null)
  }
  plugin.client.sync()
  let params: lsp.CompletionParams = {
    position: plugin.toPosition(pos),
    textDocument: { uri: plugin.uri },
    context
  }
  request.params = params
  if (abort) abort.addEventListener('abort', () => cancelCompletionRequest(plugin, request))
  return plugin.client.request<
    lsp.CompletionParams,
    lsp.CompletionItem[] | lsp.CompletionList | null
  >('textDocument/completion', params)
}

// Look for non-alphanumeric prefixes in the completions, and return a
// regexp that matches them, to use in validFor
function prefixRegexp(items: readonly lsp.CompletionItem[]) {
  let step = Math.ceil(items.length / 50),
    prefixes: string[] = []
  for (let i = 0; i < items.length; i += step) {
    let item = items[i]!,
      text = item.textEdit?.newText || item.textEditText || item.insertText || item.label
    if (!/^\w/.test(text)) {
      let prefix = /^[^\w]*/.exec(text)![0]
      if (prefixes.indexOf(prefix) < 0) prefixes.push(prefix)
    }
  }
  if (!prefixes.length) return /^\w*$/
  return new RegExp(
    '^(?:' +
      prefixes.map((RegExp as any).escape || (s => s.replace(/[^\w\s]/g, '\\$&'))).join('|') +
      ')?\\w*$'
  )
}

function shouldTriggerCompletion(
  plugin: LSPPlugin,
  character: string
): 'identifier' | 'triggerCharacter' | null {
  let triggers = plugin.client.serverCapabilities?.completionProvider?.triggerCharacters
  if (triggers && triggers.indexOf(character) > -1) return 'triggerCharacter'
  if (/[a-zA-Z_]/.test(character)) return 'identifier'
  return null
}

type IncompleteCompletion = {
  from: number
  to: number
  prefix: string
}

// Incomplete results only apply while typing forward in the range that
// produced them. Keeping the range here prevents a dismissed or cursor-moved
// session from changing the trigger kind of an unrelated request.
const incompleteResults = new WeakMap<LSPPlugin, IncompleteCompletion>()
// A cancelled request may still finish (for example across a worker boundary).
// Only the latest request may change the next request's incomplete-list context.
const completionRequests = new WeakMap<LSPPlugin, CompletionRequest>()

/** One document change of an open completion session, linked to the one before it. */
type SessionChange = { before: Text; changes: ChangeDesc; previous: SessionChange | null }

/**
 * The edits made while completion is pending or open, newest first. A result
 * keeps the positions of the document it was requested for, and moves them
 * through these when an option is accepted, so typing never rewrites options.
 * Part of the editor state: a discarded state never moves another's edits.
 */
export const completionEdits = StateField.define<SessionChange | null>({
  create: () => null,
  update(previous, transaction) {
    if (completionStatus(transaction.state) === null) return null
    return transaction.docChanged
      ? { before: transaction.startState.doc, changes: transaction.changes.desc, previous }
      : previous
  }
})

/** Changes from `doc` to the state's document: null when there are none, undefined when unknown. */
function changesSince(doc: Text, state: EditorState): ChangeDesc | null | undefined {
  if (state.doc === doc) return null
  let since: ChangeDesc | null = null
  for (let edit = state.field(completionEdits, false); edit; edit = edit.previous) {
    since = since ? edit.changes.composeDesc(since) : edit.changes
    if (edit.before === doc) return since
  }
  return undefined
}

type TextEdit = { from: number; to: number; text: string }

type CompletionEdits = {
  primary: { from: number; to: number }
  edits: readonly TextEdit[]
  text: string
  snippet: boolean
  adjustIndentation: boolean
  command?: lsp.Command
}

export type SalpCompletion = Completion & {
  /** Original LSP label, independent of the optional filter text. */
  salpLabel?: string
  /** Original LSP filter text, before JSON namespace alias selection. */
  salpFilterText?: string
  /** Reopen completion after accepting this item (the server's triggerSuggest command). */
  salpRetrigger?: boolean
  /** Original LSP replacement start, independent of the filtering range. */
  salpReplacementFrom?: number
  salpDocumentation?: CompletionDocumentation
}

/** The standard command a server attaches to reopen completion after an item. */
export const TRIGGER_SUGGEST_COMMAND = 'editor.action.triggerSuggest'

/** Whether accepting this item should immediately reopen completion. */
export function requestsCompletionRetrigger(item: lsp.CompletionItem): boolean {
  return item.command?.command === TRIGGER_SUGGEST_COMMAND
}

function continuesIncompleteCompletion(plugin: LSPPlugin, context: CompletionContext): boolean {
  const previous = incompleteResults.get(plugin)
  return (
    previous != null &&
    context.pos > previous.to &&
    context.state.sliceDoc(previous.from, previous.to) === previous.prefix
  )
}

/** Clear completion-list continuation state when its UI session is dismissed. */
export function clearIncompleteCompletion(plugin: LSPPlugin): void {
  incompleteResults.delete(plugin)
  cancelPendingCompletionRequest(plugin)
}

export type CompletionSessionResetReason = 'accepted' | 'closed' | 'cursor' | 'destroy' | 'explicit'
export type CompletionSessionReset = (
  reason: CompletionSessionResetReason,
  view: EditorView
) => void

/** Clear continuation hints whenever CodeMirror ends or resets the owning UI session. */
export function completionSessionLifecycle(
  onReset: CompletionSessionReset = () => {},
  closePendingOnBlur = false
): Extension {
  return ViewPlugin.fromClass(
    class {
      constructor(readonly view: EditorView) {}

      update(update: ViewUpdate) {
        const closed =
          completionStatus(update.startState) !== null && completionStatus(update.state) === null
        const movedCursor = update.selectionSet && !update.docChanged
        const accepted = update.transactions.some(
          transaction => transaction.annotation(pickedCompletion) != null
        )
        if (!closed && !movedCursor && !accepted) return
        const plugin = LSPPlugin.get(update.view)
        if (plugin) clearIncompleteCompletion(plugin)
        onReset(accepted ? 'accepted' : closed ? 'closed' : 'cursor', update.view)
      }

      destroy() {
        const plugin = LSPPlugin.get(this.view)
        if (plugin) clearIncompleteCompletion(plugin)
        onReset('destroy', this.view)
      }
    },
    {
      eventHandlers: {
        blur(event, view) {
          // CodeMirror only closes on blur once a completion tooltip exists. A
          // request can still be pending before that point, so close it here as
          // well and let the normal lifecycle invalidate its response token.
          if (!closePendingOnBlur) return
          const status = completionStatus(view.state)
          if (status === 'pending') {
            const related = event.relatedTarget as Node | null
            const tooltip = view.dom.querySelector('.cm-tooltip-autocomplete')
            if (related && tooltip?.contains(related)) return
            closeCompletion(view)
          } else if (status === null) {
            // A Ctrl-Space restart briefly has no completion state while its
            // replacement start is queued. Let its owner cancel that timer.
            onReset('closed', view)
          }
        }
      }
    }
  )
}

/**
 * Request a completion using a caller-supplied trigger character.
 *
 * Salp's CodeMirror adapter has a language-aware trigger policy. The LSP
 * server advertises the union of its structural triggers, but the adapter
 * decides which ones are meaningful for the current language/document.
 */
export function serverCompletionSourceWithTrigger(
  context: CompletionContext,
  triggerCharacter?: string,
  forceInvocation = false
): ReturnType<CompletionSource> {
  const plugin = context.view && LSPPlugin.get(context.view)
  if (!plugin || context.aborted) return null
  let triggerChar =
    triggerCharacter ?? context.state.sliceDoc(Math.max(0, context.pos - 1), context.pos)
  let triggerReason = forceInvocation
    ? 'invoked'
    : triggerCharacter
      ? 'triggerCharacter'
      : context.explicit
        ? 'invoked'
        : shouldTriggerCompletion(plugin, triggerChar)
  const continuesIncomplete = continuesIncompleteCompletion(plugin, context)
  if (!triggerReason && !continuesIncomplete) return null
  if (!continuesIncomplete) incompleteResults.delete(plugin)
  let completionContext: lsp.CompletionContext =
    triggerReason == 'triggerCharacter'
      ? { triggerKind: 2 /* TriggerCharacter */, triggerCharacter: triggerChar }
      : continuesIncomplete && !forceInvocation
        ? { triggerKind: 3 /* TriggerForIncompleteCompletions */ }
        : { triggerKind: 1 /* Invoked */ }
  cancelPendingCompletionRequest(plugin)
  const request: CompletionRequest = { cancelled: false, settled: false }
  completionRequests.set(plugin, request)
  return getCompletions(plugin, context.pos, completionContext, request, context).then(
    result => {
      if (context.aborted || request.cancelled || completionRequests.get(plugin) !== request)
        return null
      if (LSPPlugin.get(context.view!) !== plugin) {
        completionRequests.delete(plugin)
        request.settled = true
        return null
      }
      completionRequests.delete(plugin)
      request.settled = true
      if (!result) {
        incompleteResults.delete(plugin)
        return null
      }
      if (Array.isArray(result)) result = { items: result } as lsp.CompletionList
      const ranges = result.items.map(item =>
        completionItemRange(context, item, result.itemDefaults)
      )
      const start = ranges.reduce((from, range) => Math.min(from, range.from), context.pos)
      const { from, labels } = commonFilterStart(context, result.items, ranges, start)
      const to = context.pos
      if (result.isIncomplete) {
        incompleteResults.set(plugin, {
          from,
          to,
          prefix: context.state.sliceDoc(from, to)
        })
      } else {
        incompleteResults.delete(plugin)
      }
      let defaultCommitChars = result.itemDefaults?.commitCharacters
      let config = context.state.facet(completionConfig)
      const managedDocumentation = context.state.facet(managesCompletionDocumentation)
      return {
        from,
        to,
        options: result.items.map<Completion>((item, i) => {
          let text = item.textEdit?.newText ?? item.textEditText ?? item.insertText ?? item.label
          let option: SalpCompletion = {
            label: labels[i]!,
            displayLabel: item.labelDetails?.detail
              ? `${item.label}${item.labelDetails.detail}`
              : item.label,
            salpLabel: item.label,
            salpFilterText: item.filterText,
            type: item.kind && kindToType[item.kind],
            boost: item.preselect ? 99 : undefined,
            salpRetrigger: requestsCompletionRetrigger(item),
            salpReplacementFrom: ranges[i]!.from
          }
          let insertTextFormat = item.insertTextFormat ?? result.itemDefaults?.insertTextFormat
          if (item.commitCharacters && item.commitCharacters != defaultCommitChars)
            option.commitCharacters = item.commitCharacters
          if (item.detail || item.labelDetails?.description)
            option.detail = item.detail || item.labelDetails?.description
          if (item.sortText) option.sortText = item.sortText
          const itemEdits: CompletionEdits = {
            primary: ranges[i]!,
            edits: checkedAdditionalEdits(context, item.additionalTextEdits ?? []),
            text,
            snippet: insertTextFormat == 2 /* Snippet */,
            adjustIndentation: (item.insertTextMode ?? result.itemDefaults?.insertTextMode) !== 1,
            // Reopening completion is an editor action, not a server command.
            command: requestsCompletionRetrigger(item) ? undefined : item.command
          }
          option.apply = (view, completion, from, to) => {
            const mapped = changesSince(context.state.doc, view.state)
            // Without `completionEdits` the replacement range is unknown after an edit.
            if (mapped === undefined) return
            const apply = applyCompletionEdits(itemEdits, mapped, plugin)
            if (typeof apply === 'function') apply(view, completion, from, to)
          }
          const documentation = item.documentation
          let docs: CompletionDocumentation | undefined
          if (documentation) {
            docs = {
              load: () => renderDocInfo(plugin, documentation),
              label: item.label,
              source: documentation
            }
          } else if (
            item.data != null &&
            plugin.client.serverCapabilities?.completionProvider?.resolveProvider
          ) {
            docs = { load: lazyResolveInfo(plugin, item), label: item.label, source: item.data }
          }
          if (docs) {
            if (managedDocumentation) option.salpDocumentation = docs
            else option.info = docs.load
          }
          return option
        }),
        commitCharacters: defaultCommitChars,
        validFor: result.isIncomplete ? undefined : (config.validFor ?? prefixRegexp(result.items)),
        map: mapResult
      }
    },
    err => {
      const current = completionRequests.get(plugin) === request
      if (current) completionRequests.delete(plugin)
      request.settled = true
      if (context.aborted || request.cancelled || !current || isTransientLspError(err)) return null
      throw err
    }
  )
}

/** Moves the filtering range only; options map their own edits through `completionEdits`. */
function mapResult(result: CompletionResult, changes: ChangeDesc): CompletionResult {
  return {
    ...result,
    from: changes.mapPos(result.from, -1),
    to: result.to == null ? undefined : changes.mapPos(result.to, 1)
  }
}

function applyCompletionEdits(
  item: CompletionEdits,
  mapped: ChangeDesc | null,
  plugin: LSPPlugin
): Completion['apply'] {
  const apply = item.snippet
    ? applySnippetEdits(item.edits, item.text, mapped, item.adjustIndentation)
    : applyEdits(item.edits, item.text, mapped)
  const primary = item.primary
  const from = mapped ? mapped.mapPos(primary.from, -1) : primary.from
  const to = mapped ? mapped.mapPos(primary.to, 1) : primary.to
  const insert: Completion['apply'] = (view, completion) => apply(view, completion, from, to)
  return item.command ? withCompletionCommand(plugin, item.command, insert) : insert
}

function mappedExtraEdits(edits: readonly TextEdit[], mapped: ChangeDesc | null) {
  let changes: ChangeSpec[] = []
  for (let { from, to, text } of edits) {
    if (mapped) {
      if (mapped.touchesRange(from, to)) continue
      from = mapped.mapPos(from, 1)
      to = mapped.mapPos(to, -1)
    }
    changes.push({ from, to, insert: text })
  }
  return changes
}

function applyEdits(edits: readonly TextEdit[], text: string, mapped: ChangeDesc | null) {
  return (view: EditorView, completion: Completion, from: number, to: number) => {
    let base = insertCompletionText(view.state, text, from, to)
    let changes = mappedExtraEdits(edits, mapped)
    view.dispatch(base, { changes, annotations: pickedCompletion.of(completion) })
  }
}

function applySnippetEdits(
  edits: readonly TextEdit[],
  text: string,
  mapped: ChangeDesc | null,
  adjustIndentation: boolean
) {
  return (view: EditorView, completion: Completion, from: number, to: number) => {
    const additional = mappedExtraEdits(edits, mapped)
    if (!additional.length) {
      view.dispatch(
        snippetTransactionSpec(view.state, text, from, to, completion, adjustIndentation)
      )
      return
    }
    // Build the snippet against the edited state, then dispatch both edits as
    // one transaction. Subscribers never see an import without its completion,
    // and undo restores both while snippet tab stops retain their final offsets.
    const beforeSnippet = view.state.update({ changes: additional })
    view.dispatch(
      { changes: beforeSnippet.changes },
      {
        ...snippetTransactionSpec(
          beforeSnippet.state,
          text,
          beforeSnippet.changes.mapPos(from, 1),
          beforeSnippet.changes.mapPos(to, -1),
          completion,
          adjustIndentation
        ),
        sequential: true
      }
    )
  }
}

function withCompletionCommand(
  plugin: LSPPlugin,
  command: lsp.Command,
  apply: Completion['apply']
): Completion['apply'] {
  return (view, completion, from, to) => {
    if (typeof apply == 'function') apply(view, completion, from, to)
    else
      view.dispatch({
        ...insertCompletionText(view.state, apply ?? completion.label, from, to),
        annotations: pickedCompletion.of(completion)
      })
    void plugin.client
      .request<lsp.ExecuteCommandParams, unknown>('workspace/executeCommand', command)
      .catch(error => plugin.reportError('Completion command failed', error))
  }
}

/// A completion source that requests completions from a language
/// server. Add [`completionEdits`](#lsp-client.completionEdits) next to
/// it: without it, options cannot be accepted once the document changed.
export const serverCompletionSource: CompletionSource = context => {
  return serverCompletionSourceWithTrigger(context)
}

export function hasIncompleteCompletion(plugin: LSPPlugin, context?: CompletionContext): boolean {
  return context ? continuesIncompleteCompletion(plugin, context) : incompleteResults.has(plugin)
}

function checkedAdditionalEdits(
  context: CompletionContext,
  additional: readonly lsp.TextEdit[]
): TextEdit[] {
  let edits: TextEdit[] = []
  for (let edit of additional) {
    let from = fromPositionChecked(context.state.doc, edit.range.start)
    let to = fromPositionChecked(context.state.doc, edit.range.end)
    if (from != null && to != null && from <= to) edits.push({ from, to, text: edit.newText })
  }
  return edits
}

function completionItemRange(
  cx: CompletionContext,
  item: lsp.CompletionItem,
  defaults: lsp.CompletionList['itemDefaults']
): { from: number; to: number } {
  // An item's textEdit always takes precedence over list defaults. Use replace
  // mode so accepting a suggestion in the middle of a token consumes its suffix.
  const defaultRange = defaults?.editRange
  let range = item.textEdit
    ? 'range' in item.textEdit
      ? item.textEdit.range
      : item.textEdit.replace
    : defaultRange
      ? 'replace' in defaultRange
        ? defaultRange.replace
        : defaultRange
      : null
  if (!range) return cx.state.wordAt(cx.pos) || { from: cx.pos, to: cx.pos }
  let from = fromPositionChecked(cx.state.doc, range.start)
  let to = fromPositionChecked(cx.state.doc, range.end)
  return from == null || to == null || from > to ? { from: cx.pos, to: cx.pos } : { from, to }
}

/**
 * Where the text that filters the options starts, and what each is compared with.
 * Items may start at different places: after `Math.`, TypeScript offers `[Symbol]`,
 * which replaces the dot, next to members that start behind it. CodeMirror has one
 * start per list, so use the latest one if every earlier item's filter text has the
 * characters up to there, which it then leaves out. Else use the earliest, `start`.
 */
function commonFilterStart(
  context: CompletionContext,
  items: readonly lsp.CompletionItem[],
  ranges: readonly { from: number }[],
  start: number
): { from: number; labels: string[] } {
  const filterTexts = items.map(item => item.filterText || item.label)
  const latest = ranges.reduce(
    (latest, range) => Math.max(latest, Math.min(range.from, context.pos)),
    start
  )
  if (latest === start) return { from: start, labels: filterTexts }
  const skipped = context.state.sliceDoc(start, latest)
  const labels: string[] = []
  for (const [i, text] of filterTexts.entries()) {
    const { from } = ranges[i]!
    const label = from < latest ? textAfter(text, skipped.slice(from - start)) : text
    if (label === null) return { from: start, labels: filterTexts }
    labels.push(label)
  }
  return { from: latest, labels }
}

/**
 * The part of `text` after the characters of `typed`, from its next name on: `size` for
 * `(await p).size` and `p.`. Null if `text` doesn't have them in this order.
 */
function textAfter(text: string, typed: string): string | null {
  let end = 0
  for (const character of typed.replace(/\s+/gu, '')) {
    const at = text.indexOf(character, end)
    if (at < 0) return null
    end = at + character.length
  }
  return text.slice(end).replace(/^[^\p{L}\p{N}_$#]+/u, '')
}

function renderDocInfo(plugin: LSPPlugin, doc: string | lsp.MarkupContent) {
  let elt = document.createElement('div')
  elt.className = 'cm-lsp-documentation cm-lsp-completion-documentation'
  renderDocumentation(plugin, elt, plugin.docToHTML(doc))
  return elt
}

function lazyResolveInfo(plugin: LSPPlugin, item: lsp.CompletionItem) {
  let pending: Promise<HTMLElement | null> | null = null
  return () => {
    if (!pending) {
      plugin.client.sync()
      pending = plugin.client
        .request<lsp.CompletionItem, lsp.CompletionItem>('completionItem/resolve', item)
        .then(resolved =>
          resolved?.documentation ? renderDocInfo(plugin, resolved.documentation) : null
        )
        .catch(() => null)
    }
    return pending
  }
}

const kindToType: { [kind: number]: string } = {
  1: 'text', // Text
  2: 'method', // Method
  3: 'function', // Function
  4: 'class', // Constructor
  5: 'property', // Field
  6: 'variable', // Variable
  7: 'class', // Class
  8: 'interface', // Interface
  9: 'namespace', // Module
  10: 'property', // Property
  11: 'keyword', // Unit
  12: 'constant', // Value
  13: 'constant', // Enum
  14: 'keyword', // Keyword
  15: 'snippet', // Snippet
  16: 'constant', // Color
  17: 'file', // File
  18: 'reference', // Reference
  19: 'folder', // Folder
  20: 'constant', // EnumMember
  21: 'constant', // Constant
  22: 'class', // Struct
  23: 'event', // Event
  24: 'operator', // Operator
  25: 'type' // TypeParameter
}
