import { LSPPlugin, type LSPClient } from '@salpland/codemirror-lsp'
import { Facet, Prec, type EditorState, type EditorSelection } from '@codemirror/state'
import { keymap, type EditorView, type KeyBinding } from '@codemirror/view'
import { mapUnchangedRange } from './textReplacement'
import { lineStartsOf } from '~/utils/lineStarts'
import {
  isFormattableDocumentPath,
  isJsonDocumentPath,
  isMcfunctionDocumentPath
} from './documentPathKinds'

export { isFormattableDocumentPath, isJsonDocumentPath, isMcfunctionDocumentPath }

export type LspPosition = {
  line: number
  character: number
}

export type LspRange = {
  start: LspPosition
  end: LspPosition
}

export type LspTextEdit = {
  range: LspRange
  newText: string
}

export type FormattingOptions = {
  tabSize: number
  insertSpaces: boolean
}

type FormattingParams = {
  textDocument: { uri: string }
  options: FormattingOptions
  range?: LspRange
}

export type FormatScope = 'auto' | 'document'

type TextChange = { from: number; to: number; insert: string }

/**
 * Return formatting changes that keep unchanged non-whitespace tokens as
 * anchors. Formatters commonly return one replacement for the whole file;
 * applying that replacement as-is makes CodeMirror map a cursor to the end of
 * the replacement instead of keeping it beside the same property.
 */
export function formattingChanges(current: string, formatted: string): TextChange[] {
  if (current === formatted) return []

  const changes: TextChange[] = []
  let currentEnd = 0
  let formattedEnd = 0
  for (;;) {
    const currentToken = tokenFrom(current, currentEnd)
    const formattedToken = tokenFrom(formatted, formattedEnd)
    const currentDone = currentToken === current.length
    if (
      currentDone !== (formattedToken === formatted.length) ||
      (!currentDone && current.charCodeAt(currentToken) !== formatted.charCodeAt(formattedToken))
    )
      return [minimalDocumentChange(current, formatted)]
    if (!sameSpan(current, currentEnd, currentToken, formatted, formattedEnd, formattedToken))
      changes.push({
        from: currentEnd,
        to: currentToken,
        insert: formatted.slice(formattedEnd, formattedToken)
      })
    if (currentDone) return changes
    currentEnd = currentToken + 1
    formattedEnd = formattedToken + 1
  }
}

/** The characters `\s` matches. */
function isWhitespace(code: number): boolean {
  if (code < 160) return code === 32 || (code >= 9 && code <= 13)
  return (
    code === 160 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

/** Offset of the first non-whitespace character at or after `offset`, or the text's end. */
function tokenFrom(text: string, offset: number): number {
  while (offset < text.length && isWhitespace(text.charCodeAt(offset))) offset++
  return offset
}

function sameSpan(
  left: string,
  leftFrom: number,
  leftTo: number,
  right: string,
  rightFrom: number,
  rightTo: number
): boolean {
  if (leftTo - leftFrom !== rightTo - rightFrom) return false
  while (leftFrom < leftTo)
    if (left.charCodeAt(leftFrom++) !== right.charCodeAt(rightFrom++)) return false
  return true
}

export function mapSelectionThroughFormatting(
  selection: EditorSelection,
  state: EditorState,
  changes: readonly TextChange[]
): EditorSelection {
  return selection.map(state.changes(changes), -1)
}

function minimalDocumentChange(current: string, next: string): TextChange {
  let prefix = 0
  const maxPrefix = Math.min(current.length, next.length)
  while (prefix < maxPrefix && current.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++

  let suffix = 0
  const maxSuffix = Math.min(current.length - prefix, next.length - prefix)
  while (
    suffix < maxSuffix &&
    current.charCodeAt(current.length - suffix - 1) === next.charCodeAt(next.length - suffix - 1)
  )
    suffix++

  return {
    from: prefix,
    to: current.length - suffix,
    insert: next.slice(prefix, next.length - suffix)
  }
}

/** Whether this editor should reserve Shift+Alt+F for LSP document formatting. */
export const salpFormattingEnabled = Facet.define<boolean, boolean>({
  combine: values => values.some(Boolean)
})

export function formattingOptions(state: EditorState): FormattingOptions {
  return {
    tabSize: state.tabSize,
    insertSpaces: false
  }
}

export function formattingRequest(
  uri: string,
  options: FormattingOptions,
  range?: LspRange
): {
  method: 'textDocument/formatting' | 'textDocument/rangeFormatting'
  params: FormattingParams
} {
  return {
    method: range ? 'textDocument/rangeFormatting' : 'textDocument/formatting',
    params: {
      textDocument: { uri },
      options: { ...options, insertSpaces: false },
      ...(range ? { range } : {})
    }
  }
}

export function lspRangeForSelection(
  selection: { empty: boolean; from: number; to: number },
  toPosition: (offset: number) => LspPosition
): LspRange | undefined {
  if (selection.empty) return undefined
  return {
    start: toPosition(selection.from),
    end: toPosition(selection.to)
  }
}

function canFormat(plugin: LSPPlugin, range = false): boolean {
  if (!isFormattableDocumentPath(plugin.uri)) {
    return false
  }
  const capabilities = plugin.client.serverCapabilities
  return range
    ? capabilities?.documentRangeFormattingProvider !== false
    : capabilities?.documentFormattingProvider !== false
}

function requestFormatting(
  view: EditorView,
  plugin: LSPPlugin,
  range?: LspRange
): Promise<boolean> {
  const request = formattingRequest(plugin.uri, formattingOptions(view.state), range)

  plugin.client.sync()
  const original = view.state.doc
  return plugin.client.withMapping(async mapping => {
    try {
      const response = await plugin.client.request<FormattingParams, LspTextEdit[] | null>(
        request.method,
        request.params
      )
      if (!response?.length || LSPPlugin.get(view) !== plugin) {
        return false
      }

      const changes: TextChange[] = []
      const changed = mapping.getMapping(plugin.uri)
      if (!changed && original !== view.state.doc) return false
      const lineStarts = lineStartsOf(original.toString())
      for (const edit of response) {
        const from = offsetAt(lineStarts, original.length, edit.range.start)
        const to = offsetAt(lineStarts, original.length, edit.range.end)
        if (from === null || to === null || to < from) return false
        const target = mapUnchangedRange(changed, from, to)
        if (!target) return false
        changes.push({ ...target, insert: edit.newText })
      }

      if (changes.length === 0) {
        return false
      }
      const { doc } = view.state
      if (!orderedTextChanges(changes, doc.length)) {
        return false
      }

      const normalizedChanges =
        changes.length === 1 && changes[0]!.from === 0 && changes[0]!.to === doc.length
          ? formattingChanges(doc.toString(), changes[0]!.insert)
          : changes
      const mappedSelection = mapSelectionThroughFormatting(
        view.state.selection,
        view.state,
        normalizedChanges
      )
      view.dispatch({ changes: normalizedChanges, selection: mappedSelection, userEvent: 'format' })
      return true
    } catch (error) {
      plugin.reportError('Formatting request failed', error)
      return false
    }
  })
}

function pluginFor(view: EditorView): LSPPlugin | null {
  return LSPPlugin.get(view)
}

/** Whether the active document/selection can be formatted with one LSP action. */
export function canFormatDocument(view: EditorView, scope: FormatScope = 'auto'): boolean {
  const plugin = pluginFor(view)
  return (
    !view.state.readOnly &&
    !!plugin &&
    canFormat(plugin, scope === 'auto' && !view.state.selection.main.empty)
  )
}

/** Format the selection when non-empty, otherwise format the whole document. */
export function formatDocument(view: EditorView, scope: FormatScope = 'auto'): Promise<boolean> {
  if (!canFormatDocument(view, scope)) {
    return Promise.resolve(false)
  }
  const plugin = pluginFor(view)
  if (!plugin) return Promise.resolve(false)
  const range =
    scope === 'auto'
      ? // `toPosition` reads the plugin's view from `this`; keep the method
        // receiver intact when passing it to the range mapper.
        lspRangeForSelection(view.state.selection.main, offset => plugin.toPosition(offset))
      : undefined
  return requestFormatting(view, plugin, range)
}

/** CodeMirror keybinding adapter for the selection-aware formatter action. */
export function runDocumentFormat(view: EditorView): boolean {
  if (!view.state.facet(salpFormattingEnabled)) {
    return false
  }
  if (view.state.readOnly) {
    return false
  }
  // Shift+Alt+F is a reserved editor shortcut. Consume it while the LSP
  // plugin is unavailable so the browser/CodeMirror doesn't insert `f`.
  if (!canFormatDocument(view)) {
    return true
  }
  void formatDocument(view)
  return true
}

/** Salp replacement for the generic CodeMirror LSP format keymap. */
export const salpFormatKeymap: readonly KeyBinding[] = [
  {
    key: 'Shift-Alt-f',
    run: runDocumentFormat,
    preventDefault: true
  }
]

/** Install the format keybinding at high precedence over other LSP keymaps. */
export function salpFormattingExtension() {
  return Prec.high(keymap.of(salpFormatKeymap))
}

function offsetAt(
  lineStarts: readonly number[],
  sourceLength: number,
  position: LspPosition
): number | null {
  if (
    !Number.isInteger(position.line) ||
    !Number.isInteger(position.character) ||
    position.line < 0 ||
    position.character < 0 ||
    position.line >= lineStarts.length
  ) {
    return null
  }
  const start = lineStarts[position.line]!
  const end =
    position.line + 1 < lineStarts.length ? lineStarts[position.line + 1]! - 1 : sourceLength
  return position.character > end - start ? null : start + position.character
}

/**
 * The changes in document order, or null when one is out of range or two overlap.
 * Insertions at one position keep the order the server listed them in.
 */
function orderedTextChanges(
  changes: readonly TextChange[],
  sourceLength: number
): TextChange[] | null {
  const ordered = [...changes].sort((left, right) => left.from - right.from || left.to - right.to)
  let previousTo = 0
  for (const change of ordered) {
    if (
      !Number.isInteger(change.from) ||
      !Number.isInteger(change.to) ||
      change.from < previousTo ||
      change.from > change.to ||
      change.to > sourceLength
    ) {
      return null
    }
    previousTo = change.to
  }
  return ordered
}

/** Apply LSP edits to a standalone source snapshot, preserving UTF-16 offsets. */
export function applyLspTextEdits(source: string, edits: readonly LspTextEdit[]): string | null {
  const lineStarts = lineStartsOf(source)
  const changes: TextChange[] = []
  for (const edit of edits) {
    const from = offsetAt(lineStarts, source.length, edit.range.start)
    const to = offsetAt(lineStarts, source.length, edit.range.end)
    if (from === null || to === null) return null
    changes.push({ from, to, insert: edit.newText })
  }
  const ordered = orderedTextChanges(changes, source.length)
  if (!ordered) return null

  const chunks: string[] = []
  let end = 0
  for (const change of ordered) {
    chunks.push(source.slice(end, change.from), change.insert)
    end = change.to
  }
  chunks.push(source.slice(end))
  return chunks.join('')
}

/** Format an inactive/retained document without requiring an EditorView. */
export async function formatDocumentSource(options: {
  client: LSPClient
  uri: string
  source: string
  tabSize: number
}): Promise<string | null> {
  if (!isFormattableDocumentPath(options.uri)) {
    return null
  }
  if (options.client.serverCapabilities?.documentFormattingProvider === false) {
    return null
  }

  try {
    options.client.sync()
    const request = formattingRequest(options.uri, {
      tabSize: options.tabSize,
      insertSpaces: false
    })
    const edits = await options.client.request<FormattingParams, LspTextEdit[] | null>(
      request.method,
      request.params
    )
    if (!edits?.length) {
      return null
    }
    const formatted = applyLspTextEdits(options.source, edits)
    return formatted === options.source ? null : formatted
  } catch {
    // Save should remain best-effort when the formatter is unavailable.
    return null
  }
}
