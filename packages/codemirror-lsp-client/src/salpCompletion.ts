import {
  autocompletion,
  pickedCompletion,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource
} from '@codemirror/autocomplete'
import { LSPPlugin } from './plugin'
import {
  completionEdits,
  hasIncompleteCompletion,
  serverCompletionSource,
  serverCompletionSourceWithTrigger,
  type CompletionSessionReset,
  type SalpCompletion
} from './completion'
import {
  EditorState,
  Facet,
  type Extension,
  type StateEffect,
  type Text,
  type TransactionSpec
} from '@codemirror/state'
import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view'
import { completionDocumentation } from './completionDocumentation'
import { salpCompletionKeymap } from './completionKeymap'
import { snippetSessions } from './snippet'

/** Structural characters that can start a language-aware completion request. */
export const SALP_COMPLETION_TRIGGERS = [
  '"',
  '@',
  '<',
  '(',
  '.',
  '/',
  ':',
  ' ',
  ',',
  '[',
  '{',
  '=',
  '!',
  '~',
  '^',
  '-'
] as const

// JSON follows VS Code: a quote or a key/value colon opens suggestions, and
// typing a word opens them too. Brackets do not, so Enter after `{` or `[`
// splits the brackets instead of accepting a suggestion. The remaining
// characters refine values inside strings (paths, Molang, identifiers).
const JSON_COMPLETION_TRIGGERS = new Set<string>(['"', '@', '<', '.', '/', ':', '=', '!'])
const MCFUNCTION_COMPLETION_TRIGGERS = new Set<string>([
  ' ',
  '@',
  ',',
  '[',
  '{',
  '=',
  ':',
  '"',
  '<',
  '!',
  '~',
  '^',
  '-',
  '/',
  '.'
])
const MOLANG_COMPLETION_TRIGGERS = new Set<string>(['.'])
const COMPLETION_TRIGGER_CHARACTERS = new Set<string>(SALP_COMPLETION_TRIGGERS)

/**
 * Ask the server on the next task instead of after a debounce. A running query
 * keeps replaying later keystrokes, so fast typing still sends one request,
 * and the menu can open within a frame of the reply. An explicit
 * `startCompletion` keeps CodeMirror's fixed 50 ms start delay.
 */
export const SALP_COMPLETION_TYPING_DELAY_MS = 0

/** JSON prefixes outside CodeMirror's default identifier trigger set still need a filtered request. */
export function shouldForceUnquotedJsonCompletion(
  context: Pick<CompletionContext, 'explicit' | 'pos' | 'state'>,
  isJson: boolean
): boolean {
  if (!isJson || context.explicit || context.pos <= 0) return false
  const typed = [...context.state.sliceDoc(Math.max(0, context.pos - 2), context.pos)].at(-1)
  if (!typed) return false
  return /^[0-9-]$/u.test(typed) || (typed.codePointAt(0) ?? 0) > 0x7f
}

function isIdentifierTrigger(character: string): boolean {
  return /^[a-zA-Z_]$/u.test(character)
}

type ContributedTriggers = (languageId: string) => readonly string[]

function salpTriggerCharacter(
  plugin: LSPPlugin,
  character: string,
  isJson: boolean,
  contributedTriggers: ContributedTriggers
): string | null {
  if (isJson && JSON_COMPLETION_TRIGGERS.has(character)) return character
  if (contributedTriggers(plugin.languageID).includes(character)) return character
  if (plugin.languageID === 'mcfunction' && MCFUNCTION_COMPLETION_TRIGGERS.has(character)) {
    return character
  }
  if (plugin.languageID === 'molang' && MOLANG_COMPLETION_TRIGGERS.has(character)) {
    return character
  }
  return null
}

function previousCharacter(context: Pick<CompletionContext, 'pos' | 'state'>): string {
  return context.pos > 0 ? context.state.sliceDoc(context.pos - 1, context.pos) : ''
}

function isJsonCompletionDocument(
  plugin: LSPPlugin,
  isJsonDocument: (uri: string) => boolean
): boolean {
  // The IDE's LSP URI can be virtualized (for example, expression editors
  // append a fragment), while the plugin language ID still identifies the
  // document accurately.
  return isJsonDocument(plugin.uri) || plugin.languageID === 'json' || plugin.languageID === 'jsonc'
}

/** Preserve abort listeners while making a supported non-ASCII/numeric prefix explicit. */
function asExplicitCompletionContext(context: CompletionContext): CompletionContext {
  const explicit = Object.create(context) as CompletionContext
  Object.defineProperty(explicit, 'explicit', { value: true })
  return explicit
}

/** The options whose label has a namespace, as columns: option index and filter texts. */
type NamespaceTable = {
  option: number[]
  full: string[]
  suffix: string[]
  fullLower: string[]
  suffixLower: string[]
}

/** Read the texts from the LSP labels: `label` holds whichever text the last prefix chose. */
function namespaceTable(options: readonly Completion[]): NamespaceTable {
  const table: NamespaceTable = {
    option: [],
    full: [],
    suffix: [],
    fullLower: [],
    suffixLower: []
  }
  for (let index = 0; index < options.length; index++) {
    const option = options[index]! as SalpCompletion
    const full = option.salpLabel ?? option.label
    const separator = full.lastIndexOf(':')
    if (separator < 0) continue
    const suffix = option.salpFilterText ?? full.slice(separator + 1)
    table.option.push(index)
    table.full.push(full)
    table.suffix.push(suffix)
    table.fullLower.push(full.toLowerCase())
    table.suffixLower.push(suffix.toLowerCase())
  }
  return table
}

function jsonNamespaceFilterOptions(
  options: readonly Completion[],
  table: NamespaceTable,
  typedPrefix: string
): readonly Completion[] {
  const prefix = typedPrefix.toLowerCase()
  let updated: Completion[] | null = null
  for (let row = 0; row < table.option.length; row++) {
    const index = table.option[row]!
    const option = options[index]!
    // Prefer the namespace while it is being typed. At an empty slot or for
    // a suffix prefix, filter on the part users actually type.
    const label =
      prefix.length > 0 &&
      table.fullLower[row]!.startsWith(prefix) &&
      !table.suffixLower[row]!.startsWith(prefix)
        ? table.full[row]!
        : table.suffix[row]!
    if (label !== option.label) {
      updated ??= options.slice()
      updated[index] = { ...option, label, displayLabel: option.displayLabel ?? table.full[row]! }
    }
  }
  return updated ?? options
}

/** Preserve CodeMirror's live filtering and Salp's quote-range application behavior. */
function adaptLspCompletionResult(
  result: CompletionResult,
  cursor: number,
  json?: { doc: Text }
): CompletionResult {
  const from = json ? jsonCompletionPrefixStart(json.doc, cursor, result.from) : result.from
  const inString = json && from > 0 && json.doc.sliceString(from - 1, from) === '"'
  const initialPrefix = json?.doc.sliceString(from, cursor) ?? ''
  const newlyTypedJsonTrigger = (text: string) => {
    const character = text.slice(-1)
    return (
      text !== initialPrefix &&
      text.length >= initialPrefix.length &&
      JSON_COMPLETION_TRIGGERS.has(character)
    )
  }
  const validFor =
    result.validFor == null
      ? undefined
      : inString
        ? (text: string) => !newlyTypedJsonTrigger(text) && !/["\r\n]/u.test(text)
        : (text: string) => !newlyTypedJsonTrigger(text) && !/[\s"'{}[\],:]/u.test(text)
  const namespaces = json ? namespaceTable(result.options) : null
  return mappedFilteringResult(
    {
      ...result,
      // LSP labels retain their namespace for display, but users commonly
      // type just the suffix (`add` for `minecraft:addrider`). CodeMirror
      // filters on `label`, so use that suffix as the filter text while the
      // original display label and server-owned apply edit remain intact.
      options: namespaces
        ? jsonNamespaceFilterOptions(result.options, namespaces, initialPrefix)
        : result.options
    },
    from,
    cursor,
    validFor,
    validFor != null ? namespaces : null
  )
}

function mappedFilteringResult(
  result: CompletionResult,
  from: number,
  to: number,
  validFor: ((text: string) => boolean) | undefined,
  /** Rows of `result.options`; set for complete JSON lists, whose labels follow the prefix. */
  namespaces: NamespaceTable | null
): CompletionResult {
  const underlyingMap = result.map
  const underlyingUpdate = result.update
  return {
    ...result,
    from,
    to,
    filter: true,
    // CodeMirror consults `update` only after `validFor` fails. Route complete
    // JSON lists through a cheap synchronous update so an already-open menu can
    // switch between full namespace and suffix aliases as each key is typed.
    validFor: namespaces ? undefined : validFor,
    update: namespaces
      ? (current, currentFrom, currentTo, context) => {
          const prefix = context.state.sliceDoc(currentFrom, currentTo)
          if (validFor && !validFor(prefix)) return null
          const unwrapped = {
            ...current,
            map: underlyingMap,
            update: underlyingUpdate,
            validFor
          }
          const updated = underlyingUpdate
            ? underlyingUpdate(unwrapped, currentFrom, currentTo, context)
            : unwrapped
          if (!updated) return null
          const table =
            updated.options === current.options ? namespaces : namespaceTable(updated.options)
          return mappedFilteringResult(
            { ...updated, options: jsonNamespaceFilterOptions(updated.options, table, prefix) },
            currentFrom,
            currentTo,
            validFor,
            table
          )
        }
      : underlyingUpdate,
    map: underlyingMap
      ? (current, changes) => {
          const mapped = underlyingMap(
            {
              ...current,
              map: underlyingMap,
              update: underlyingUpdate,
              validFor
            },
            changes
          )
          return mapped
            ? mappedFilteringResult(
                mapped,
                changes.mapPos(from, -1),
                changes.mapPos(to, 1),
                validFor,
                namespaces && mapped.options !== current.options
                  ? namespaceTable(mapped.options)
                  : namespaces
              )
            : null
        }
      : undefined
  }
}

/** Start of the prefix VS Code filters for a JSON key or value. */
function jsonCompletionPrefixStart(doc: Text, cursor: number, replacementFrom?: number): number {
  const line = doc.lineAt(cursor)
  const lowerBound = Math.max(line.from, Math.min(cursor, replacementFrom ?? line.from))
  // Property edits include their opening quote. Value edits generally start
  // just inside it. The server range therefore gives us a comment-aware bound
  // without rescanning a potentially huge minified JSONC line.
  if (lowerBound < cursor && doc.sliceString(lowerBound, lowerBound + 1) === '"') {
    return lowerBound + 1
  }

  let start = cursor
  while (start > lowerBound) {
    const character = doc.sliceString(start - 1, start)
    // A colon always refreshes an unquoted result. It may be the JSON key/value
    // delimiter or a namespace separator; the server resolves that ambiguity,
    // and the refreshed list filters on the suffix after it.
    if (/\s|["'{}[\],:]/u.test(character)) break
    start--
  }
  return start
}

/** Whether the cursor is inside the document's leading block comment. */
function inLeadingBlockComment(context: CompletionContext): boolean {
  const doc = context.state.doc
  let start = 0
  while (start < context.pos && /\s/u.test(doc.sliceString(start, start + 1))) start++
  if (doc.sliceString(start, start + 2) !== '/*') return false
  // Scan only up to the comment's end, not the document before the cursor.
  const cursor = doc.iterRange(start + 2, context.pos)
  let carry = ''
  while (!cursor.next().done) {
    const text = carry + cursor.value
    if (text.includes('*/')) return false
    carry = text.slice(-1)
  }
  return true
}

/** LSP completion source with Salp's activation, filtering, and range behavior. */
export function createSalpLspCompletionSource(
  isJsonDocument: (uri: string) => boolean,
  consumeForcedInvocation: (context: CompletionContext) => boolean = () => false,
  consumeTrackedTrigger?: (context: CompletionContext) => string | null,
  contributedTriggers: ContributedTriggers = () => []
): CompletionSource {
  return context => {
    const plugin = context.view ? LSPPlugin.get(context.view) : null
    if (!plugin) return null
    // Like VS Code, allow quick suggestions in JSON strings and let the server choose candidates.
    const isJson = isJsonCompletionDocument(plugin, isJsonDocument)
    const forcedInvocation = consumeForcedInvocation(context)
    const previous = previousCharacter(context)
    // A number can begin a score range, duration, or block-state value even
    // though it is outside CodeMirror's identifier activation characters.
    const forcedPrefix =
      shouldForceUnquotedJsonCompletion(context, isJson) ||
      (!context.explicit && plugin.languageID === 'mcfunction' && /^[0-9]$/u.test(previous))
    const trackedTrigger = consumeTrackedTrigger?.(context) ?? null
    const candidateTrigger =
      trackedTrigger ?? (consumeTrackedTrigger == null && !context.explicit ? previous : null)
    const directiveHeader =
      isJson &&
      (candidateTrigger === '(' || candidateTrigger === ',') &&
      inLeadingBlockComment(context)
    const trigger = directiveHeader
      ? candidateTrigger
      : candidateTrigger
        ? salpTriggerCharacter(plugin, candidateTrigger, isJson, contributedTriggers)
        : null
    const continuesIncomplete = hasIncompleteCompletion(plugin, context)

    if (
      !context.explicit &&
      !continuesIncomplete &&
      !forcedInvocation &&
      !forcedPrefix &&
      !trigger &&
      !isIdentifierTrigger(previous)
    ) {
      return null
    }

    const pending = forcedInvocation
      ? serverCompletionSourceWithTrigger(asExplicitCompletionContext(context), undefined, true)
      : forcedPrefix
        ? serverCompletionSource(asExplicitCompletionContext(context))
        : trigger
          ? serverCompletionSourceWithTrigger(context, trigger)
          : serverCompletionSource(context)
    if (!pending) return null
    return Promise.resolve(pending).then(result =>
      result
        ? adaptLspCompletionResult(
            result,
            context.pos,
            isJson ? { doc: context.state.doc } : undefined
          )
        : null
    )
  }
}

type PendingCompletionTrigger = {
  character: string
  at: number
  through: number
}

type SalpCompletionSession = {
  pendingTrigger: PendingCompletionTrigger | null
  forceNextCompletion: boolean
}

function captureExplicitCompletionStartEffect(): StateEffect<unknown> {
  let captured: StateEffect<unknown> | null = null
  const target = {
    state: EditorState.create({ extensions: autocompletion() }),
    dispatch(spec: TransactionSpec) {
      const effects =
        spec.effects == null ? [] : Array.isArray(spec.effects) ? spec.effects : [spec.effects]
      captured = effects[0] ?? null
    }
  }
  startCompletion(target as unknown as EditorView)
  if (!captured) throw new Error('Unable to identify CodeMirror startCompletion effect')
  return captured
}

const explicitCompletionStartEffect = captureExplicitCompletionStartEffect()

function isExplicitCompletionStart(effect: StateEffect<unknown>): boolean {
  return (
    effect.value === true &&
    // StateEffect keeps its type private, but effect identity is the only way
    // to distinguish startCompletion from an arbitrary boolean-valued effect.
    (effect as unknown as { type: unknown }).type ===
      (explicitCompletionStartEffect as unknown as { type: unknown }).type
  )
}

function completionSession(
  sessions: WeakMap<EditorView, SalpCompletionSession>,
  view: EditorView
): SalpCompletionSession {
  let session = sessions.get(view)
  if (!session) {
    session = { pendingTrigger: null, forceNextCompletion: false }
    sessions.set(view, session)
  }
  return session
}

function trackedCompletionTriggers(
  sessions: WeakMap<EditorView, SalpCompletionSession>,
  contributedTriggers: ContributedTriggers
): Extension {
  return ViewPlugin.fromClass(
    class {
      constructor(readonly view: EditorView) {
        completionSession(sessions, view)
      }

      update(update: ViewUpdate) {
        const session = completionSession(sessions, update.view)
        let pending = session.pendingTrigger
        const additional = contributedTriggers(LSPPlugin.get(update.view)?.languageID ?? '')
        for (const transaction of update.transactions) {
          const accepted = transaction.annotation(pickedCompletion)
          if (accepted) {
            session.forceNextCompletion = (accepted as SalpCompletion).salpRetrigger === true
          }
          if (!transaction.docChanged) {
            // CodeMirror keeps CompletionContext.explicit true for the lifetime
            // of an explicitly opened session, including its automatic refreshes.
            // Match the actual startCompletion effect type so unrelated boolean
            // effects cannot turn a trigger or incomplete refresh into Invoked.
            const explicitPendingRestart = transaction.effects.some(isExplicitCompletionStart)
            if (explicitPendingRestart) session.forceNextCompletion = true
            if (transaction.selection || explicitPendingRestart) pending = null
            continue
          }
          if (!transaction.isUserEvent('input') || !transaction.newSelection.main.empty) {
            pending = null
            continue
          }

          const changes: {
            fromA: number
            toA: number
            fromB: number
            toB: number
            inserted: string
          }[] = []
          transaction.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
            changes.push({ fromA, toA, fromB, toB, inserted: inserted.toString() })
          })
          const cursor = transaction.newSelection.main.head
          const typed = changes.find(change => cursor >= change.fromB && cursor <= change.toB)
          if (typed == null) {
            pending = null
            continue
          }

          const beforeCursor = typed.inserted.slice(0, cursor - typed.fromB)
          // A line break never opens completion; VS Code waits for a quote or
          // a word on the new line, so a second Enter adds another line.
          if (/[\r\n]/u.test(beforeCursor) || !transaction.isUserEvent('input.type')) {
            pending = null
            continue
          }
          let triggerIndex = -1
          for (let index = beforeCursor.length - 1; index >= 0; index--) {
            if (
              COMPLETION_TRIGGER_CHARACTERS.has(beforeCursor[index]!) ||
              additional.includes(beforeCursor[index]!)
            ) {
              triggerIndex = index
              break
            }
          }
          if (triggerIndex >= 0) {
            pending = {
              character: beforeCursor[triggerIndex]!,
              at: typed.fromB + triggerIndex,
              through: cursor
            }
          } else if (
            pending &&
            typed.fromA === pending.through &&
            typed.toA === typed.fromA &&
            cursor === typed.toB
          ) {
            pending = {
              ...pending,
              at: transaction.changes.mapPos(pending.at, -1),
              through: cursor
            }
          } else {
            pending = null
          }
        }
        session.pendingTrigger = pending
      }

      destroy() {
        sessions.delete(this.view)
      }
    }
  )
}

/** Autocomplete facet that overrides other sources with Salp LSP completions. */
/**
 * A host-supplied completion source for context the server cannot see, such
 * as variables of the document that owns an embedded expression. When it
 * returns a result it answers instead of the server; otherwise the server
 * source runs unchanged. `override` would otherwise drop language data.
 */
export const salpExtraCompletions = Facet.define<CompletionSource>()

function withExtraCompletions(server: CompletionSource): CompletionSource {
  return context => {
    const [extra] = context.state.facet(salpExtraCompletions)
    const result = extra?.(context)
    if (!result) return server(context)
    // Extras are synchronous in practice; an async extra still falls back.
    return result instanceof Promise ? result.then(value => value ?? server(context)) : result
  }
}

export function createSalpLspCompletion(
  isJsonDocument: (uri: string) => boolean,
  contributedTriggers: ContributedTriggers = () => []
): Extension {
  const sessions = new WeakMap<EditorView, SalpCompletionSession>()
  const resetSession: CompletionSessionReset = (reason, view) => {
    const session = sessions.get(view)
    if (!session) return
    session.pendingTrigger = null
    if (reason !== 'accepted') session.forceNextCompletion = false
  }
  const source = createSalpLspCompletionSource(
    isJsonDocument,
    context => {
      if (!context.view) return false
      const session = completionSession(sessions, context.view)
      const force = session.forceNextCompletion
      session.forceNextCompletion = false
      return force
    },
    context => {
      if (!context.view) return null
      const session = completionSession(sessions, context.view)
      const trigger = session.pendingTrigger
      session.pendingTrigger = null
      if (
        !trigger ||
        context.pos !== trigger.through ||
        context.state.sliceDoc(trigger.at, trigger.at + 1) !== trigger.character
      ) {
        return null
      }
      return trigger.character
    },
    contributedTriggers
  )
  return [
    autocompletion({
      override: [withExtraCompletions(source)],
      // The shared keymap below owns completion keys at a stable precedence.
      // CodeMirror's built-in map has an interaction grace period that can let
      // host Enter/Tab bindings run before the first suggestion is selectable.
      defaultKeymap: false,
      activateOnTyping: true,
      activateOnTypingDelay: SALP_COMPLETION_TYPING_DELAY_MS,
      // Suggestions are selectable as soon as they are visible.
      interactionDelay: 0,
      updateSyncTime: 0,
      activateOnCompletion: completion => (completion as SalpCompletion).salpRetrigger === true
    }),
    completionEdits,
    completionDocumentation,
    trackedCompletionTriggers(sessions, contributedTriggers),
    salpCompletionKeymap(resetSession),
    snippetSessions()
  ]
}
