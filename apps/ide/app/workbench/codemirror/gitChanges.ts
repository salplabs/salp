import { Chunk, type DiffConfig } from '@codemirror/merge'
import {
  EditorSelection,
  EditorState,
  StateEffect,
  StateField,
  Text,
  Transaction,
  type Extension
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  WidgetType,
  gutter,
  keymap,
  type BlockInfo,
  type Command,
  type DecorationSet,
  type ViewUpdate
} from '@codemirror/view'
import { highlightingFor, language } from '@codemirror/language'
import { highlightTree } from '@lezer/highlight'
import type { GitChangesSource } from './gitChangesKey'
import { editorMenuContributions } from './editorMenuContributions'
import { mirroredEdit } from './editorAnnotations'

/**
 * Bounds a worst-case rediff (huge, very different regions) so a keystroke
 * never stalls; the result is then marked imprecise but still usable.
 */
const DIFF_CONFIG: DiffConfig = { scanLimit: 500, timeout: 30 }

type GitDiffState = { base: Text | null; chunks: readonly Chunk[] }
const EMPTY: GitDiffState = { base: null, chunks: [] }

/** Replace the text the buffer is compared against; `null` hides the markers. */
export const setGitBase = StateEffect.define<Text | null>()

function buildChunks(base: Text, doc: Text): readonly Chunk[] {
  // An unchanged file shares the buffer's own Text, so there is nothing to diff.
  return base === doc ? [] : Chunk.build(base, doc, DIFF_CONFIG)
}

/**
 * Changed line ranges against the base. Edits rediff only the region around
 * each change (`Chunk.updateB`), as the merge view does on every keystroke.
 */
export const gitDiffField = StateField.define<GitDiffState>({
  create: () => EMPTY,
  update(value, tr) {
    for (const effect of tr.effects)
      if (effect.is(setGitBase))
        value = effect.value
          ? { base: effect.value, chunks: buildChunks(effect.value, tr.state.doc) }
          : EMPTY
    if (tr.docChanged && value.base && !tr.effects.some(effect => effect.is(setGitBase)))
      value = {
        base: value.base,
        chunks: Chunk.updateB(value.chunks, value.base, tr.newDoc, tr.changes, DIFF_CONFIG)
      }
    return value
  }
})

export function gitChunks(state: EditorState): readonly Chunk[] {
  return state.field(gitDiffField, false)?.chunks ?? []
}

/** Parses a base text from disk or git; `Text` itself splits on every line-break style. */
export function gitBaseText(source: string): Text {
  return Text.of(source.split(/\r\n?|\n/))
}

/** First chunk whose last line ends at or after `pos`; chunks are sorted and disjoint. */
function chunkIndexAt(chunks: readonly Chunk[], pos: number): number {
  let low = 0,
    high = chunks.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (chunks[mid]!.endB < pos) low = mid + 1
    else high = mid
  }
  return low
}

type GitLineChange = 'added' | 'modified' | 'deleted'

/** What changed on the line starting at `lineFrom` and ending at `lineTo`. */
export function gitLineChange(
  chunks: readonly Chunk[],
  lineFrom: number,
  lineTo: number
): GitLineChange | null {
  const chunk = chunks[chunkIndexAt(chunks, lineFrom)]
  if (!chunk || chunk.fromB > lineTo) return null
  if (chunk.fromB === chunk.toB) return 'deleted'
  return chunk.fromA === chunk.toA ? 'added' : 'modified'
}

class ChangeMarker extends GutterMarker {
  override readonly elementClass: string
  constructor(readonly change: GitLineChange) {
    super()
    this.elementClass = `cm-salp-git-${change}`
  }
  override eq(other: GutterMarker) {
    return other instanceof ChangeMarker && other.change === this.change
  }
}
const markers: Record<GitLineChange, ChangeMarker> = {
  added: new ChangeMarker('added'),
  modified: new ChangeMarker('modified'),
  deleted: new ChangeMarker('deleted')
}

/** The change on the line at `pos`; a removal belongs to the line after it. */
function chunkAt(state: EditorState, pos: number): Chunk | undefined {
  const line = state.doc.lineAt(Math.min(pos, state.doc.length))
  const chunks = gitChunks(state)
  const chunk = chunks[chunkIndexAt(chunks, line.from)]
  return chunk && chunk.fromB <= line.to ? chunk : undefined
}

function chunkAtCursor(state: EditorState): Chunk | undefined {
  return chunkAt(state, state.selection.main.head)
}

/** Open the inline diff for the change at a position, or close it with `null`. */
const setGitPeek = StateEffect.define<number | null>()

/**
 * Where the inline diff is open: the start of its change in the buffer, or
 * null. It follows edits and closes once its change is gone (e.g. reverted).
 */
export const gitPeekField = StateField.define<number | null>({
  create: () => null,
  update(pos, tr) {
    if (pos !== null && tr.docChanged) pos = tr.changes.mapPos(pos)
    for (const effect of tr.effects) if (effect.is(setGitPeek)) pos = effect.value
    if (pos === null) return null
    const chunk = chunkAt(tr.state, pos)
    return chunk ? chunk.fromB : null
  }
})

/** The change whose inline diff is open. */
function gitPeekChunk(state: EditorState): Chunk | undefined {
  const pos = state.field(gitPeekField, false)
  return pos === null || pos === undefined ? undefined : chunkAt(state, pos)
}

function moveToChange(view: EditorView, forward: boolean): boolean {
  const chunks = gitChunks(view.state)
  if (!chunks.length) return false
  // An open inline diff, not the cursor, is where stepping starts: a gutter click opens it without moving the cursor.
  const peek = gitPeekChunk(view.state)
  let target: Chunk
  if (peek) {
    const index = chunks.indexOf(peek) + (forward ? 1 : -1)
    target = chunks[(index + chunks.length) % chunks.length]!
  } else {
    const line = view.state.doc.lineAt(view.state.selection.main.head)
    target = forward
      ? (chunks.find(chunk => chunk.fromB > line.to) ?? chunks[0]!)
      : (chunks.findLast(chunk => chunk.endB < line.from) ?? chunks[chunks.length - 1]!)
  }
  const pos = Math.min(target.fromB, view.state.doc.length)
  const peekOpen = !!peek
  view.dispatch({
    selection: EditorSelection.cursor(pos),
    // An open inline diff moves along with the cursor.
    effects: [
      EditorView.scrollIntoView(pos, { y: 'center' }),
      ...(peekOpen ? [setGitPeek.of(target.fromB)] : [])
    ],
    userEvent: 'select'
  })
  return true
}

export const nextGitChange: Command = view => moveToChange(view, true)
export const previousGitChange: Command = view => moveToChange(view, false)

/** Restore the change under the cursor to its base text, as one undoable edit. */
export const revertGitChange: Command = view => revertChunk(view, chunkAtCursor(view.state))

function revertChunk(view: EditorView, chunk: Chunk | undefined): boolean {
  const { state } = view
  const base = state.field(gitDiffField, false)?.base
  if (!base || !chunk || state.readOnly) return false
  let insert = base.sliceString(chunk.fromA, Math.max(chunk.fromA, chunk.toA - 1))
  if (chunk.fromA !== chunk.toA && chunk.toB <= state.doc.length) insert += state.lineBreak
  view.dispatch({
    changes: { from: chunk.fromB, to: Math.min(state.doc.length, chunk.toB), insert },
    userEvent: 'revert'
  })
  return true
}

/** Toggle the inline diff of the change under the cursor. */
export const toggleGitChangePeek: Command = view => {
  const chunk = chunkAtCursor(view.state)
  if (!chunk) return false
  const open = gitPeekChunk(view.state) === chunk
  view.dispatch({ effects: setGitPeek.of(open ? null : chunk.fromB) })
  return true
}

export const closeGitChangePeek: Command = view => {
  if (view.state.field(gitPeekField, false) == null) return false
  view.dispatch({ effects: setGitPeek.of(null) })
  return true
}

/** Removed text longer than this renders without syntax highlighting. */
const HIGHLIGHT_LIMIT = 20_000
/** Removed lines past this collapse into a summary row. */
const DELETED_LINE_LIMIT = 200

const icons = {
  previous: '<path d="m5 12l7-7l7 7m-7 7V5"/>',
  next: '<path d="M12 5v14m7-7l-7 7l-7-7"/>',
  revert:
    '<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/>',
  close: '<path d="M18 6L6 18M6 6l12 12"/>'
}

function iconButton(
  icon: keyof typeof icons,
  label: string,
  tooltip: string,
  run: () => void,
  disabled = false
): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'cm-salp-git-peek-button'
  button.title = tooltip
  button.setAttribute('aria-label', label)
  button.disabled = disabled
  // Lucide glyphs (ISC); a raw widget cannot use the app's icon components.
  button.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[icon]}</svg>`
  // Keep focus (and the selection) in the editor.
  button.addEventListener('mousedown', event => event.preventDefault())
  button.addEventListener('click', event => {
    event.preventDefault()
    run()
  })
  return button
}

/** Appends `text` to line divs, splitting on newlines and marking changed ranges. */
function renderDeletedLines(
  dom: HTMLElement,
  state: EditorState,
  text: string,
  changes: readonly { fromA: number; toA: number }[]
) {
  const lineCount = text.split('\n', DELETED_LINE_LIMIT + 2).length
  const shown =
    lineCount > DELETED_LINE_LIMIT + 1
      ? text.slice(0, nthIndexOf(text, '\n', DELETED_LINE_LIMIT))
      : text
  let line = newLine()
  let changeIndex = 0
  function newLine() {
    const div = dom.appendChild(document.createElement('div'))
    div.className = 'cm-line cm-salp-git-peek-deleted'
    return div
  }
  // Splits [from, to) at newlines and at the edges of changed ranges.
  function add(from: number, to: number, cls: string) {
    for (let at = from; at < to;) {
      if (shown.charCodeAt(at) === 10) {
        if (!line.firstChild) line.appendChild(document.createElement('br'))
        line = newLine()
        at++
        continue
      }
      let stop = to
      const newline = shown.indexOf('\n', at)
      if (newline > -1 && newline < stop) stop = newline
      while (changeIndex < changes.length && changes[changeIndex]!.toA <= at) changeIndex++
      const change = changes[changeIndex]
      const inside = !!change && change.fromA <= at
      if (change) stop = Math.min(stop, inside ? change.toA : Math.max(change.fromA, at + 1))
      const classes = [cls, inside ? 'cm-salp-git-peek-deletedText' : ''].filter(Boolean)
      const node = document.createTextNode(shown.slice(at, stop))
      if (classes.length) {
        const span = line.appendChild(document.createElement('span'))
        span.className = classes.join(' ')
        span.appendChild(node)
      } else line.appendChild(node)
      at = stop
    }
  }
  const lang = state.facet(language)
  if (lang && shown.length <= HIGHLIGHT_LIMIT) {
    let pos = 0
    highlightTree(
      lang.parser.parse(shown),
      { style: tags => highlightingFor(state, tags) },
      (from, to, cls) => {
        if (from > pos) add(pos, from, '')
        add(from, to, cls)
        pos = to
      }
    )
    add(pos, shown.length, '')
  } else add(0, shown.length, '')
  if (!line.firstChild) line.appendChild(document.createElement('br'))
  if (shown.length < text.length) {
    const more = dom.appendChild(document.createElement('div'))
    more.className = 'cm-salp-git-peek-more'
    let hidden = 1
    for (let at = shown.length + 1; (at = text.indexOf('\n', at) + 1) > 0;) hidden++
    more.textContent = `${hidden} more removed lines`
  }
}

function nthIndexOf(text: string, search: string, n: number): number {
  let index = -1
  for (let i = 0; i < n; i++) index = text.indexOf(search, index + 1)
  return index
}

class GitPeekWidget extends WidgetType {
  constructor(
    readonly base: Text,
    readonly chunk: Chunk,
    readonly index: number,
    readonly count: number,
    readonly readOnly: boolean,
    /** Current lines in the change; counted here so `eq` needn't track positions. */
    readonly added: number
  ) {
    super()
  }

  // The card shows only the base side, so edits above the change that merely
  // shift `fromB`/`toB` keep the existing DOM instead of rebuilding it.
  override eq(other: GitPeekWidget) {
    const a = this.chunk,
      b = other.chunk
    return (
      other.base === this.base &&
      other.index === this.index &&
      other.count === this.count &&
      other.readOnly === this.readOnly &&
      other.added === this.added &&
      a.fromA === b.fromA &&
      a.toA === b.toA &&
      (a.fromB === a.toB) === (b.fromB === b.toB) &&
      a.changes.length === b.changes.length &&
      // Change offsets are relative to the chunk, so shifting it leaves them equal.
      a.changes.every((change, i) => {
        const o = b.changes[i]!
        return (
          change.fromA === o.fromA &&
          change.toA === o.toA &&
          change.fromB === o.fromB &&
          change.toB === o.toB
        )
      })
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const { chunk, base } = this
    const dom = document.createElement('div')
    // The card continues over the current lines; without any, it closes here.
    dom.className = `cm-salp-git-peek${chunk.fromB < chunk.toB ? ' cm-salp-git-peek-open' : ''}`
    dom.setAttribute('role', 'region')
    dom.setAttribute('aria-label', `Change ${this.index + 1} of ${this.count}`)

    const card = dom.appendChild(document.createElement('div'))
    card.className = 'cm-salp-git-peek-card'
    const header = card.appendChild(document.createElement('div'))
    header.className = 'cm-salp-git-peek-header'
    const kind = gitLineChange([chunk], chunk.fromB, chunk.fromB) ?? 'modified'
    const badge = header.appendChild(document.createElement('span'))
    badge.className = `cm-salp-git-peek-kind cm-salp-git-peek-kind-${kind}`
    badge.textContent = kind === 'added' ? 'Added' : kind === 'deleted' ? 'Removed' : 'Modified'
    const position = header.appendChild(document.createElement('span'))
    position.className = 'cm-salp-git-peek-position'
    position.textContent = `${this.index + 1} of ${this.count}`
    const stats = header.appendChild(document.createElement('span'))
    stats.className = 'cm-salp-git-peek-stats'
    const removed =
      chunk.fromA === chunk.toA
        ? 0
        : base.lineAt(chunk.endA).number - base.lineAt(chunk.fromA).number + 1
    const { added } = this
    for (const [count, sign, cls] of [
      [added, '+', 'added'],
      [removed, '\u2212', 'removed']
    ] as const) {
      if (!count) continue
      const span = stats.appendChild(document.createElement('span'))
      span.className = `cm-salp-git-peek-count-${cls}`
      span.textContent = `${sign}${count}`
    }
    const actions = header.appendChild(document.createElement('div'))
    actions.className = 'cm-salp-git-peek-actions'
    const single = this.count < 2
    actions.append(
      iconButton(
        'previous',
        'Previous change',
        'Previous change',
        () => previousGitChange(view),
        single
      ),
      iconButton('next', 'Next change', 'Next change', () => nextGitChange(view), single),
      iconButton(
        'revert',
        'Revert this change',
        'Revert',
        () => {
          revertChunk(view, gitPeekChunk(view.state))
          view.focus()
        },
        this.readOnly
      ),
      iconButton('close', 'Close inline diff', 'Close', () => {
        closeGitChangePeek(view)
        view.focus()
      })
    )

    if (chunk.fromA < chunk.toA) {
      const body = card.appendChild(document.createElement('div'))
      body.className = 'cm-salp-git-peek-body'
      renderDeletedLines(
        body,
        view.state,
        base.sliceString(chunk.fromA, chunk.endA),
        inlineChanges(chunk, base, view.state.doc)
      )
    }
    return dom
  }

  override ignoreEvent() {
    return true
  }
}

/**
 * Word-level edits within a line. An edit that spans a line break is a whole
 * added or removed line, which the line background already shows.
 */
function inlineChanges(chunk: Chunk, base: Text, doc: Text) {
  // A pure addition or removal changed every character; word marks would add nothing.
  if (chunk.fromA === chunk.toA || chunk.fromB === chunk.toB) return []
  return chunk.changes.filter(
    change =>
      !base.sliceString(chunk.fromA + change.fromA, chunk.fromA + change.toA).includes('\n') &&
      chunk.fromB + change.toB <= doc.length &&
      !doc.sliceString(chunk.fromB + change.fromB, chunk.fromB + change.toB).includes('\n')
  )
}

const insertedLine = Decoration.line({ class: 'cm-salp-git-peek-inserted' })
const lastInsertedLine = Decoration.line({
  class: 'cm-salp-git-peek-inserted cm-salp-git-peek-last'
})
const insertedText = Decoration.mark({ class: 'cm-salp-git-peek-insertedText' })

/** The open change's removed lines as a block above it, and its current lines highlighted. */
const gitPeekDecorations = EditorView.decorations.compute(
  [gitPeekField, gitDiffField, EditorState.readOnly],
  (state): DecorationSet => {
    const chunk = gitPeekChunk(state)
    const base = state.field(gitDiffField, false)?.base
    if (!chunk || !base) return Decoration.none
    const chunks = gitChunks(state)
    const { doc } = state
    // A removal at the very end has no following line; show it below the last one.
    const atEnd = chunk.fromB > doc.length
    const decorations = [
      Decoration.widget({
        widget: new GitPeekWidget(
          base,
          chunk,
          chunks.indexOf(chunk),
          chunks.length,
          state.readOnly,
          chunk.fromB === chunk.toB
            ? 0
            : doc.lineAt(Math.min(chunk.endB, doc.length)).number -
                doc.lineAt(Math.min(chunk.fromB, doc.length)).number +
                1
        ),
        block: true,
        side: atEnd ? 1 : -1
      }).range(Math.min(chunk.fromB, doc.length))
    ]
    if (chunk.fromB < chunk.toB) {
      const last = doc.lineAt(Math.min(chunk.endB, doc.length)).number
      for (let n = doc.lineAt(chunk.fromB).number; n <= last; n++)
        decorations.push((n === last ? lastInsertedLine : insertedLine).range(doc.line(n).from))
      for (const change of inlineChanges(chunk, base, doc))
        if (change.fromB < change.toB)
          decorations.push(insertedText.range(chunk.fromB + change.fromB, chunk.fromB + change.toB))
    }
    return Decoration.set(decorations, true)
  }
)

type GitChangeGutterOptions = {
  source: GitChangesSource
  path: string
  /** Unsaved edits mean the buffer no longer equals the file on disk. */
  dirty(): boolean
}

/** Resolves the base from git status, fetching index text only for files git reports changed. */
function baseResolver({ source, path, dirty }: GitChangeGutterOptions) {
  return ViewPlugin.define(view => {
    let key: string | null | undefined
    let generation = 0
    let destroyed = false
    const apply = (base: Text | null) => {
      if (!destroyed) view.dispatch({ effects: setGitBase.of(base) })
    }
    const resolve = () => {
      const next = source.state(path)
      if (next === 'unknown' || next === key) return
      key = next
      const request = ++generation
      if (next === null) return apply(null)
      // The file matches the index, and an unmodified buffer matches the file.
      // With unsaved edits, the file on disk is the base: no git call, and an
      // ignored file (absent from status, so "clean") never reads a missing blob.
      if (next === 'clean' && !dirty()) return apply(view.state.doc)
      void (next === 'clean' ? source.saved(path) : source.original(path)).then(
        text => {
          if (request === generation) apply(text === null ? null : gitBaseText(text))
        },
        () => {
          if (request === generation) key = undefined
        }
      )
    }
    const unsubscribe = source.subscribe(resolve)
    // Plugins cannot dispatch while the view is being constructed.
    queueMicrotask(resolve)
    // Status was read before the reload, so the rebase is provisional: a fresh
    // read either confirms the file is clean or switches the base to the index.
    const rebaseClean = () => {
      if (key !== 'clean' || dirty()) return
      apply(view.state.doc)
      key = undefined
      source.refresh()
    }
    return {
      update(update: ViewUpdate) {
        // A reload from disk arrives without a user event; edits mirrored from a
        // split pane are the user's own and carry `mirroredEdit`. For a file git reports clean, a buffer that is not dirty equals
        // the index, so it becomes the base again instead of showing the reload as edits.
        if (
          key === 'clean' &&
          update.docChanged &&
          !update.transactions.some(
            tr => tr.annotation(Transaction.userEvent) !== undefined || tr.annotation(mirroredEdit)
          )
        )
          queueMicrotask(rebaseClean)
      },
      destroy() {
        destroyed = true
        generation++
        unsubscribe()
      }
    }
  })
}

/**
 * Added, modified and deleted line markers against the git index. Markers are
 * looked up per visible line by binary search, so the gutter's cost follows
 * the viewport, not the size of the change.
 */
export function gitChangeGutter(options: GitChangeGutterOptions): Extension {
  return [
    gitDiffField,
    baseResolver(options),
    gutter({
      class: 'cm-salp-git-gutter',
      lineMarker(view, line: BlockInfo) {
        const change = gitLineChange(gitChunks(view.state), line.from, line.to)
        return change ? markers[change] : null
      },
      lineMarkerChange: update =>
        update.startState.field(gitDiffField, false) !== update.state.field(gitDiffField, false),
      initialSpacer: () => markers.added,
      domEventHandlers: {
        // Clicking a marker opens its change inline; clicking it again closes it.
        mousedown(view, line, event) {
          if ((event as MouseEvent).button !== 0) return false
          const chunk = chunkAt(view.state, line.from)
          if (!chunk || !gitLineChange([chunk], line.from, line.to)) return false
          const open = gitPeekChunk(view.state) === chunk
          view.dispatch({ effects: setGitPeek.of(open ? null : chunk.fromB) })
          event.preventDefault()
          return true
        }
      }
    }),
    gitPeekField,
    gitPeekDecorations,
    keymap.of([
      { key: 'Alt-F5', run: nextGitChange },
      { key: 'Shift-Alt-F5', run: previousGitChange },
      { key: 'Escape', run: closeGitChangePeek }
    ]),
    editorMenuContributions.of(view => {
      if (!gitChunks(view.state).length) return null
      return {
        id: 'editor-git',
        actions: [
          {
            id: 'editor.nextChange',
            title: 'Next Change',
            icon: 'i-lucide-arrow-down-to-line',
            // Alt-F5 is CodeMirror's binding; the menu only shows it.
            defaultKeybind: { key: 'F5', alt: true },
            run: () => {
              view.focus()
              nextGitChange(view)
            }
          },
          {
            id: 'editor.previousChange',
            title: 'Previous Change',
            icon: 'i-lucide-arrow-up-to-line',
            defaultKeybind: { key: 'F5', alt: true, shift: true },
            run: () => {
              view.focus()
              previousGitChange(view)
            }
          },
          {
            id: 'editor.showChange',
            title:
              gitPeekChunk(view.state) && gitPeekChunk(view.state) === chunkAtCursor(view.state)
                ? 'Hide Change'
                : 'Show Change',
            icon: 'i-lucide-diff',
            disabled: !chunkAtCursor(view.state),
            run: () => {
              view.focus()
              toggleGitChangePeek(view)
            }
          },
          {
            id: 'editor.revertChange',
            title: 'Revert Change',
            icon: 'i-lucide-undo-dot',
            disabled: view.state.readOnly || !chunkAtCursor(view.state),
            run: () => {
              view.focus()
              revertGitChange(view)
            }
          }
        ]
      }
    })
  ]
}
