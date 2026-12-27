import {
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  Text,
  type ChangeDesc,
  type Extension,
  type SelectionRange,
  type TransactionSpec
} from '@codemirror/state'
import { Decoration, EditorView, keymap, type Command, type DecorationSet } from '@codemirror/view'
import { indentUnit } from '@codemirror/language'
import { pickedCompletion, type Completion } from '@codemirror/autocomplete'

// LSP snippet sessions with VS Code semantics.
//
// CodeMirror's built-in `snippet()` keeps a single active snippet, so a
// completion accepted inside a tab stop replaces the outer snippet and its
// remaining stops are lost. JSON editing nests snippets constantly (a
// component, then its object, then its fields), so Salp keeps a stack of
// sessions: the innermost session owns Tab until it reaches its final stop,
// after which the enclosing session continues.

/** One placeholder occurrence. `stop` indexes the session's ordered stops. */
type SnippetField = { stop: number; from: number; to: number }

type SnippetSession = {
  fields: readonly SnippetField[]
  /** Number of stops; the last one is always the final (`$0`) stop. */
  stops: number
  active: number
}

/** A parsed LSP snippet: plain text plus field offsets into that text. */
export type ParsedSnippet = {
  text: string
  /** Fields ordered by tab-stop number; `$0` (explicit or implicit) is last. */
  fields: { stop: number; from: number; to: number }[]
  stops: number
  /** Offsets of closing characters that directly follow a tab stop. */
  closers: number[]
}

const CLOSING_CHARACTERS = new Set(['"', '}', ']', ')'])

/**
 * Parse LSP snippet syntax: `$1`, `${1}`, `${1:placeholder}` (placeholders may
 * nest), `${1|a,b|}` (lowered to its first choice), variables (replaced by
 * their default) and the `\$`, `\}`, `\\` escapes. A snippet without `$0`
 * gets an implicit final stop at its end, as in VS Code.
 */
export function parseLspSnippet(template: string): ParsedSnippet {
  let text = ''
  const raw: { seq: number; from: number; to: number }[] = []
  let index = 0
  const defaults = new Map<number, string>()

  const readNumber = () => {
    const match = /^\d+/.exec(template.slice(index))
    if (!match) return null
    index += match[0].length
    return Number(match[0])
  }

  // Parse until an unescaped `}` when nested, or the end of the template.
  const parse = (nested: boolean) => {
    while (index < template.length) {
      const character = template[index]!
      if (
        character === '\\' &&
        index + 1 < template.length &&
        '$}\\'.includes(template[index + 1]!)
      ) {
        text += template[index + 1]
        index += 2
        continue
      }
      if (nested && character === '}') return
      if (character !== '$') {
        text += character
        index++
        continue
      }
      const start = index
      index++
      const seq = readNumber()
      if (seq != null) {
        const from = text.length
        text += defaults.get(seq) ?? ''
        raw.push({ seq, from, to: text.length })
        continue
      }
      if (template[index] !== '{') {
        // A variable (`$TM_FILENAME`) or a stray dollar. Variables resolve to
        // nothing here; keep a stray dollar literally.
        const variable = /^[A-Za-z_]\w*/.exec(template.slice(index))
        if (variable) index += variable[0].length
        else text += '$'
        continue
      }
      index++
      const placeholderSeq = readNumber()
      const variable = placeholderSeq == null ? /^[A-Za-z_]\w*/.exec(template.slice(index)) : null
      if (variable) index += variable[0].length
      if (placeholderSeq == null && !variable) {
        // Not a snippet construct after all.
        text += template.slice(start, index)
        continue
      }
      const from = text.length
      if (template[index] === ':') {
        index++
        parse(true)
      } else if (template[index] === '|' && placeholderSeq != null) {
        const end = template.indexOf('|}', index + 1)
        const choices = template.slice(index + 1, end < 0 ? template.length : end)
        text += (choices.split(/(?<!\\),/u)[0] ?? '').replace(/\\(.)/gu, '$1')
        index = end < 0 ? template.length : end + 1
      } else if (placeholderSeq != null) {
        text += defaults.get(placeholderSeq) ?? ''
      }
      if (template[index] === '}') index++
      if (placeholderSeq != null) raw.push({ seq: placeholderSeq, from, to: text.length })
    }
  }
  parse(false)

  // A mirror may precede its default. Reuse the parser to position nested
  // fields and adjacent stops against the expanded text.
  for (const { seq, from, to } of raw) {
    if (seq && to > from && !defaults.has(seq)) defaults.set(seq, text.slice(from, to))
  }
  if (raw.some(field => field.from === field.to && defaults.has(field.seq))) {
    text = ''
    index = 0
    raw.length = 0
    parse(false)
  }

  if (!raw.some(field => field.seq === 0)) raw.push({ seq: 0, from: text.length, to: text.length })
  const order = [...new Set(raw.map(field => field.seq))].sort(
    (a, b) => (a === 0 ? Infinity : a) - (b === 0 ? Infinity : b)
  )
  const fields = raw
    .map(field => ({ stop: order.indexOf(field.seq), from: field.from, to: field.to }))
    .sort((a, b) => a.stop - b.stop || a.from - b.from)
  const finalStop = order.length - 1
  const closers = fields
    .filter(field => field.stop !== finalStop && CLOSING_CHARACTERS.has(text[field.to] ?? ''))
    .map(field => field.to)
  return { text, fields, stops: order.length, closers }
}

/** Re-indent continuation lines like CodeMirror's `snippet()` does. */
function instantiate(
  state: EditorState,
  from: number,
  parsed: ParsedSnippet,
  adjustIndentation: boolean
) {
  const baseIndent = /^\s*/.exec(state.doc.lineAt(from).text)![0]
  const unit = state.facet(indentUnit)
  const lines = parsed.text.split(/\r\n?|\n/)
  // Original line starts (with \n separators) and their output deltas.
  const starts: { source: number; delta: number }[] = []
  const out: string[] = []
  let source = 0
  let delta = 0
  lines.forEach((line, row) => {
    const tabs = row === 0 || !adjustIndentation ? 0 : /^\t*/.exec(line)![0].length
    if (row > 0 && adjustIndentation) {
      const indent = baseIndent + unit.repeat(tabs)
      delta += indent.length - tabs
      line = indent + line.slice(tabs)
    }
    starts.push({ source, delta })
    out.push(line)
    source += lines[row]!.length + 1
  })
  const map = (offset: number) => {
    let line = starts[0]!
    for (const candidate of starts) {
      if (candidate.source > offset) break
      line = candidate
    }
    return from + offset + line.delta
  }
  return {
    text: Text.of(out),
    fields: parsed.fields.map(field => ({
      stop: field.stop,
      from: map(field.from),
      to: map(field.to)
    })),
    closers: parsed.closers.map(map)
  }
}

const pushSession = StateEffect.define<SnippetSession>({ map: mapSession })
const setSessions = StateEffect.define<readonly SnippetSession[]>()
const addClosers = StateEffect.define<readonly Closer[]>({
  map: (closers, changes) =>
    closers.map(closer => ({ ...closer, pos: changes.mapPos(closer.pos, 1) }))
})
const removeCloser = StateEffect.define<number>()

function mapSession(session: SnippetSession, changes: ChangeDesc): SnippetSession {
  return {
    ...session,
    fields: session.fields.map(field => {
      // The active field absorbs edits at its edges; other fields do not, so
      // typing at a boundary never grows a neighbouring stop.
      const active = field.stop === session.active
      const from = changes.mapPos(field.from, active ? -1 : 1)
      const to = changes.mapPos(field.to, active ? 1 : -1)
      return { stop: field.stop, from, to: Math.max(from, to) }
    })
  }
}

function fieldsOf(session: SnippetSession, stop: number) {
  return session.fields.filter(field => field.stop === stop)
}

function rangeInside(range: SelectionRange, fields: readonly SnippetField[]) {
  return fields.some(field => field.from <= range.from && range.to <= field.to)
}

function selectionInside(selection: EditorSelection, fields: readonly SnippetField[]) {
  return selection.ranges.every(range => rangeInside(range, fields))
}

function stopSelection(session: SnippetSession, stop: number) {
  return EditorSelection.create(
    fieldsOf(session, stop).map(field => EditorSelection.range(field.from, field.to))
  )
}

const sessionsField = StateField.define<readonly SnippetSession[]>({
  create: () => [],
  update(sessions, transaction) {
    if (transaction.docChanged)
      sessions = sessions.map(session => mapSession(session, transaction.changes))
    for (const effect of transaction.effects) {
      if (effect.is(setSessions)) sessions = effect.value
      else if (effect.is(pushSession)) sessions = [...sessions, effect.value]
    }
    if (!sessions.length || (!transaction.selection && !transaction.docChanged)) return sessions
    const selection = transaction.newSelection
    // A session stays alive while the selection is inside its active stop.
    // A pointer move into another of its stops makes that stop active.
    return sessions.flatMap(session => {
      if (selectionInside(selection, fieldsOf(session, session.active))) return [session]
      if (transaction.docChanged) return []
      for (let stop = 0; stop < session.stops - 1; stop++) {
        if (selectionInside(selection, fieldsOf(session, stop)))
          return [{ ...session, active: stop }]
      }
      return []
    })
  },
  provide: field => EditorView.decorations.from(field, sessionDecorations)
})

const placeholderMark = Decoration.mark({ class: 'cm-snippetField' })
const activePlaceholderMark = Decoration.mark({ class: 'cm-snippetField cm-snippetField-active' })

function sessionDecorations(sessions: readonly SnippetSession[]): DecorationSet {
  const session = sessions.at(-1)
  if (!session) return Decoration.none
  // Only placeholders with text are marked; empty stops and the final stop
  // stay invisible, as in VS Code.
  return Decoration.set(
    session.fields
      .filter(field => field.from < field.to && field.stop < session.stops - 1)
      .map(field =>
        (field.stop === session.active ? activePlaceholderMark : placeholderMark).range(
          field.from,
          field.to
        )
      ),
    true
  )
}

type Closer = { pos: number; character: string }

// Closing quotes and brackets inserted by a snippet can be typed over, like
// the ones `closeBrackets` inserts. Markers are limited to the cursor's line.
const closersField = StateField.define<readonly Closer[]>({
  create: () => [],
  update(closers, transaction) {
    if (transaction.docChanged) {
      closers = closers.map(closer => ({
        ...closer,
        pos: transaction.changes.mapPos(closer.pos, 1)
      }))
    }
    for (const effect of transaction.effects) {
      if (effect.is(addClosers)) closers = [...closers, ...effect.value]
      else if (effect.is(removeCloser))
        closers = closers.filter(closer => closer.pos !== effect.value)
    }
    if (!closers.length || (!transaction.docChanged && !transaction.selection)) return closers
    const doc = transaction.newDoc
    const selection = transaction.newSelection
    const line = doc.lineAt(selection.main.head)
    return closers.filter(
      closer =>
        closer.pos >= line.from &&
        closer.pos < line.to &&
        doc.sliceString(closer.pos, closer.pos + 1) === closer.character
    )
  }
})

const overtypeClosers = EditorView.inputHandler.of((view, from, to, text) => {
  if (from !== to || text.length !== 1 || !CLOSING_CHARACTERS.has(text)) return false
  const { selection } = view.state
  if (selection.ranges.length !== 1 || !selection.main.empty || selection.main.head !== from)
    return false
  const closers = view.state.field(closersField, false)
  if (!closers?.some(closer => closer.pos === from && closer.character === text)) return false
  view.dispatch({
    selection: EditorSelection.cursor(from + 1),
    effects: removeCloser.of(from),
    scrollIntoView: true,
    userEvent: 'input.type'
  })
  return true
})

/** Move to the next tab stop of the innermost snippet session. */
export const nextSnippetStop: Command = view => {
  const sessions = view.state.field(sessionsField, false)
  const session = sessions?.at(-1)
  if (!sessions || !session) return false
  const next = session.active + 1
  const final = next >= session.stops - 1
  view.dispatch({
    selection: stopSelection(session, next),
    // Reaching the final stop ends this session; its parent takes over.
    effects: setSessions.of(
      final ? sessions.slice(0, -1) : [...sessions.slice(0, -1), { ...session, active: next }]
    ),
    scrollIntoView: true
  })
  return true
}

/** Move to the previous tab stop of the innermost snippet session. */
export const prevSnippetStop: Command = view => {
  const sessions = view.state.field(sessionsField, false)
  const session = sessions?.at(-1)
  if (!sessions || !session || session.active === 0) return false
  const previous = session.active - 1
  view.dispatch({
    selection: stopSelection(session, previous),
    effects: setSessions.of([...sessions.slice(0, -1), { ...session, active: previous }]),
    scrollIntoView: true
  })
  return true
}

/** Leave every active snippet session. */
export const clearSnippetSessions: Command = view => {
  if (!view.state.field(sessionsField, false)?.length) return false
  view.dispatch({ effects: setSessions.of([]) })
  return true
}

/** Whether a snippet session currently owns Tab. */
export function hasSnippetSession(state: EditorState): boolean {
  return (state.field(sessionsField, false)?.length ?? 0) > 0
}

const snippetTheme = EditorView.baseTheme({
  '.cm-snippetField': {
    backgroundColor: 'rgba(127, 127, 127, 0.12)',
    borderRadius: '2px'
  },
  '.cm-snippetField-active': {
    outline: '1px solid rgba(127, 127, 127, 0.35)'
  }
})

const snippetExtension: Extension = [
  sessionsField,
  closersField,
  Prec.highest(overtypeClosers),
  Prec.highest(
    keymap.of([
      { key: 'Tab', run: nextSnippetStop, shift: prevSnippetStop },
      { key: 'Escape', run: clearSnippetSessions }
    ])
  ),
  snippetTheme
]

/** Snippet session state, keys, closing-character overtype, and styling. */
export function snippetSessions(): Extension {
  return snippetExtension
}

type SnippetTarget = { state: EditorState; dispatch: (...specs: TransactionSpec[]) => void }

/**
 * Build the transaction spec that inserts an LSP snippet over `from..to` in
 * `state`. Fields, selection and markers are in the resulting document.
 */
export function snippetTransactionSpec(
  state: EditorState,
  template: string,
  from: number,
  to: number,
  completion?: Completion,
  adjustIndentation = true
): TransactionSpec {
  const parsed = parseLspSnippet(template.replace(/\r\n?/g, '\n'))
  const { text, fields, closers } = instantiate(state, from, parsed, adjustIndentation)
  const session: SnippetSession = { fields, stops: parsed.stops, active: 0 }
  // A snippet whose only stop is the final one needs no session.
  const sessions = parsed.stops > 1 ? [session] : []
  const closerMarkers = closers.map(pos => ({
    pos,
    character: text.sliceString(pos - from, pos - from + 1)
  }))
  const effects: StateEffect<unknown>[] = sessions.map(session => pushSession.of(session))
  if (closerMarkers.length) effects.push(addClosers.of(closerMarkers))
  // Install support in the same transaction; a newly added field still
  // receives this transaction's effects.
  if (state.field(sessionsField, false) === undefined)
    effects.push(StateEffect.appendConfig.of(snippetExtension))
  return {
    changes: { from, to, insert: text },
    selection: stopSelection(session, 0),
    effects,
    scrollIntoView: true,
    annotations: completion ? pickedCompletion.of(completion) : undefined,
    userEvent: completion ? 'input.complete' : undefined
  }
}

/** Insert an LSP snippet, nesting it inside any active snippet session. */
export function applyLspSnippet(
  target: SnippetTarget,
  template: string,
  from: number,
  to: number,
  completion?: Completion
): void {
  target.dispatch(snippetTransactionSpec(target.state, template, from, to, completion))
}
