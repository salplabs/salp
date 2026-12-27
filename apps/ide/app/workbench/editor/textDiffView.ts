import { ChangeSet, EditorState, Transaction } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { diff, getOriginalDoc, originalDocChangeEffect, unifiedMergeView } from '@codemirror/merge'
import { editorThemeExtension, resolveDocumentColorMode } from '../codemirror/editorTheme'
import { languageExtension, languageFromPath } from '../codemirror/languageSupport'
import { salpEditorSetup } from '../codemirror/editorSetup'
import { lineComments } from './lineComments'

export type TextDiffInput = {
  path: string
  original: string
  modified: string
  /** Adds a gutter to comment on lines of the modified text. */
  onComment?(line: number, text: string): void
}

const added = 'var(--salp-success, #16a34a)'
const removed = 'var(--salp-danger, #dc2626)'
const tint = (color: string, percent: number) =>
  `color-mix(in oklab, ${color} ${percent}%, transparent)`
const marker = (sign: string, color: string) => ({
  content: `"${sign}"`,
  position: 'absolute',
  insetInlineStart: '0.375rem',
  color,
  fontWeight: '600',
  userSelect: 'none',
  pointerEvents: 'none'
})

/**
 * Diff chrome over the IDE editor theme. Theme tokens resolve per color scheme, so one rule set
 * serves light and dark. `!important` outranks the merge package's scheme-specific base theme.
 */
const diffTheme = EditorView.theme({
  '.cm-scroller': { fontSize: '12.5px', lineHeight: '1.65' },
  '.cm-content': { padding: '0.5rem 0' },
  '.cm-line, .cm-deletedChunk .cm-deletedLine': {
    paddingInline: '1.5rem 1rem',
    position: 'relative'
  },
  '.cm-gutters': { paddingInlineStart: '0.25rem' },
  '.cm-lineNumbers .cm-gutterElement': {
    minWidth: '3ch',
    paddingInline: '0.5rem 0.75rem',
    fontVariantNumeric: 'tabular-nums'
  },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'transparent !important' },
  '.cm-activeLineGutter': { color: 'inherit !important' },
  // Inserted lines: green wash, a leading "+" and inline highlights of the changed text.
  '&.cm-merge-b .cm-changedLine, .cm-inlineChangedLine': {
    backgroundColor: `${tint(added, 11)} !important`
  },
  '&.cm-merge-b .cm-changedLine::before': marker('+', added),
  // Only the lines after a removed block changed in part; wholly new lines need no second green.
  '&.cm-merge-b .cm-changedText': { background: 'none !important' },
  [[1, 2, 3, 4]
    .map(
      line => `&.cm-merge-b .cm-deletedChunk${' + .cm-changedLine'.repeat(line)} .cm-changedText`
    )
    .join(', ')]: {
    background: `${tint(added, 26)} !important`,
    borderRadius: '2px'
  },
  // Removed lines render as a block widget between the new lines.
  '.cm-deletedChunk': {
    backgroundColor: `${tint(removed, 10)} !important`,
    paddingInlineStart: '0 !important'
  },
  '.cm-deletedChunk .cm-deletedLine::before': marker('−', removed),
  '.cm-deletedChunk .cm-deletedText, &.cm-merge-b .cm-deletedText': {
    background: `${tint(removed, 26)} !important`,
    borderRadius: '2px'
  },
  '.cm-deletedChunk del': { textDecoration: 'none' },
  // Change gutter: a solid bar beside the line numbers, matching the line color.
  '.cm-changeGutter': { width: '3px', paddingInlineStart: '0' },
  '.cm-changeGutter .cm-gutterElement': { padding: '0' },
  '&.cm-merge-b .cm-changedLineGutter': { background: `${added} !important` },
  '.cm-deletedLineGutter': { background: `${removed} !important` },
  '.cm-inlineChangedLineGutter': { background: 'var(--salp-warning, #d97706) !important' },
  '.cm-gutterElement.cm-changedLineGutter, .cm-gutterElement.cm-deletedLineGutter': {
    color: 'var(--salp-text-highlighted)'
  },
  // Folded unchanged lines read as a quiet divider rather than a gradient band.
  '.cm-collapsedLines': {
    margin: '0.25rem 0',
    padding: '0.25rem 1.5rem !important',
    background: 'var(--salp-surface-muted, transparent) !important',
    borderBlock: '1px solid var(--salp-divider-color, var(--salp-border))',
    color: 'var(--salp-text-muted) !important',
    fontFamily: 'ui-sans-serif, system-ui, sans-serif',
    fontSize: '11px',
    letterSpacing: '0.01em',
    '&:before': { content: '"⋯"', marginInlineEnd: '0.5rem' },
    '&:after': { content: 'none' },
    '&:hover': {
      color: 'var(--salp-text-highlighted) !important',
      background: 'var(--salp-state-hover, transparent) !important'
    }
  }
})

/** Shared read-only text comparison; callers own mount, refresh and disposal. */
export function createTextDiffView(parent: HTMLElement, input: TextDiffInput) {
  return new EditorView({
    parent,
    state: EditorState.create({
      doc: input.modified,
      extensions: [
        salpEditorSetup(),
        languageExtension(languageFromPath(input.path)),
        editorThemeExtension(resolveDocumentColorMode()),
        diffTheme,
        input.onComment ? lineComments(input.onComment) : [],
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.lineWrapping,
        unifiedMergeView({
          original: input.original,
          gutter: true,
          // A new file is one change, not a line that was edited.
          highlightChanges: input.original !== '',
          mergeControls: false,
          allowInlineDiffs: true,
          collapseUnchanged: { margin: 3, minSize: 4 }
        })
      ]
    })
  })
}

/** Update a live review without replacing its DOM, selection or scroll owner. */
export function updateTextDiffView(view: EditorView, input: TextDiffInput) {
  const changesFor = (before: string, after: string) =>
    ChangeSet.of(
      diff(before, after, { timeout: 20 }).map(change => ({
        from: change.fromA,
        to: change.toA,
        insert: after.slice(change.fromB, change.toB)
      })),
      before.length
    )
  const original = getOriginalDoc(view.state).toString()
  const modified = view.state.doc.toString()
  if (original === input.original && modified === input.modified) return
  view.dispatch({
    changes: changesFor(modified, input.modified),
    effects:
      original === input.original
        ? []
        : originalDocChangeEffect(view.state, changesFor(original, input.original)),
    annotations: Transaction.addToHistory.of(false)
  })
}
