import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { tags, type Tag } from '@lezer/highlight'
import { EditorView } from '@codemirror/view'
import type { ThemeDocument } from '@salpland/ide-runtime/protocol'

export type EditorColorMode = 'light' | 'dark'
export type EditorTheme = ThemeDocument

export const editorSelectionBackground: Record<EditorColorMode, string> = {
  light: 'var(--salp-editor-selection, rgb(249 115 22 / 0.2))',
  dark: 'var(--salp-editor-selection, rgb(251 146 60 / 0.3))'
}

const uiSans =
  'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
const uiMono =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace'

type SyntaxRole =
  | 'comment'
  | 'name'
  | 'type'
  | 'property'
  | 'function'
  | 'string'
  | 'number'
  | 'keyword'
  | 'operator'
  | 'punctuation'
  | 'meta'
  | 'invalid'

/**
 * Brand fallbacks for every editor color. The built-in Salp themes set the
 * matching `--salp-editor-*` variables at runtime; these only apply before a
 * theme is applied or when an extension theme omits a role.
 */
const fallbackSyntax: Record<EditorColorMode, Record<SyntaxRole, string>> = {
  light: {
    comment: 'var(--salp-color-neutral-500, #7b716b)',
    name: 'var(--salp-color-neutral-800, #2f2b29)',
    type: '#a16207',
    property: '#c2410c',
    function: '#7c3aed',
    string: '#007f45',
    number: '#0e7490',
    keyword: '#be123c',
    operator: 'var(--salp-color-neutral-600, #5c5450)',
    punctuation: 'var(--salp-color-neutral-500, #7b716b)',
    meta: '#7c3aed',
    invalid: '#b91c1c'
  },
  dark: {
    comment: 'var(--salp-color-neutral-400, #ada6a2)',
    name: 'var(--salp-color-neutral-200, #e8e5e4)',
    type: '#fcd34d',
    property: '#fdba74',
    function: '#c4b5fd',
    string: '#75edae',
    number: '#67e8f9',
    keyword: '#fda4af',
    operator: 'var(--salp-color-neutral-300, #dad5d3)',
    punctuation: 'var(--salp-color-neutral-400, #ada6a2)',
    meta: '#c4b5fd',
    invalid: '#f87171'
  }
}

export type EditorSyntaxRole = SyntaxRole

/** A syntax color that follows the active color scheme, for static code previews outside an editor. */
export function editorSyntaxColor(role: SyntaxRole): string {
  return `var(--salp-editor-${role}, light-dark(${fallbackSyntax.light[role]}, ${fallbackSyntax.dark[role]}))`
}

/** What each grammar tag is colored as, in the editor and in static previews. */
export const SYNTAX_TAGS: readonly { role: SyntaxRole; tag: Tag | readonly Tag[] }[] = [
  { role: 'comment', tag: tags.comment },
  { role: 'name', tag: [tags.name, tags.variableName] },
  { role: 'type', tag: [tags.typeName, tags.className, tags.namespace] },
  { role: 'property', tag: [tags.propertyName, tags.attributeName] },
  { role: 'function', tag: [tags.function(tags.variableName), tags.function(tags.propertyName)] },
  { role: 'string', tag: [tags.string, tags.special(tags.string), tags.regexp] },
  { role: 'meta', tag: tags.bool },
  { role: 'number', tag: [tags.number, tags.atom, tags.constant(tags.name)] },
  {
    role: 'keyword',
    tag: [tags.keyword, tags.null, tags.operatorKeyword, tags.definitionKeyword]
  },
  { role: 'operator', tag: tags.operator },
  { role: 'punctuation', tag: tags.punctuation },
  { role: 'meta', tag: [tags.meta, tags.link] },
  { role: 'invalid', tag: tags.invalid }
]
const ROLE_STYLE: Partial<Record<SyntaxRole, Record<string, string>>> = {
  comment: { fontStyle: 'italic' },
  keyword: { fontWeight: '600' },
  invalid: { textDecoration: 'underline wavy' }
}

function syntaxStyle(mode: EditorColorMode): HighlightStyle {
  return HighlightStyle.define(
    [
      ...SYNTAX_TAGS.map(({ role, tag }) => ({
        tag,
        color: `var(--salp-editor-${role}, ${fallbackSyntax[mode][role]})`,
        ...ROLE_STYLE[role]
      })),
      { tag: tags.emphasis, fontStyle: 'italic' },
      { tag: tags.strong, fontWeight: '700' }
    ],
    { themeType: mode }
  )
}

const lightSyntax = syntaxStyle('light')
const darkSyntax = syntaxStyle('dark')

/** Shared tooltip / completion / hover chrome for LSP + lint popovers. */
const tooltipChrome = {
  '.cm-tooltip': {
    maxWidth: 'min(28rem, 80vw)',
    maxHeight: 'min(40vh, 22rem)',
    overflow: 'auto',
    borderRadius: '0.625rem',
    fontFamily: uiSans,
    fontSize: '0.8125rem',
    lineHeight: '1.45',
    letterSpacing: '0.01em',
    zIndex: '40'
  },
  '.cm-tooltip.cm-tooltip-autocomplete': {
    fontFamily: uiSans,
    maxHeight: 'none',
    maxWidth: 'none',
    overflow: 'visible',
    // Radius lives on the list so selection clips; outer stays visible for docs.
    padding: '0',
    backgroundColor: 'transparent',
    border: 'none',
    boxShadow: 'none'
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    minWidth: 'min(24rem, 85vw)',
    maxWidth: 'min(36rem, 90vw)',
    maxHeight: 'min(28vh, 14rem)',
    overflow: 'auto',
    fontFamily: uiSans,
    margin: '0',
    padding: '0.25rem 0',
    borderRadius: '0.625rem',
    listStyle: 'none'
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    fontFamily: uiSans,
    padding: '0.2rem 0.55rem',
    margin: '0 0.25rem',
    borderRadius: '0.375rem'
  },
  '.cm-completionLabel': {
    fontFamily: uiMono,
    fontSize: '0.8125rem'
  },
  '.cm-completionDetail': {
    fontFamily: uiSans,
    fontStyle: 'normal',
    opacity: '0.7',
    fontSize: '0.75rem',
    marginLeft: '0.65rem'
  },
  // Clearer glyphs than CM's hollow □ / ▢ defaults for JSON schema items.
  '.cm-completionIcon': {
    opacity: '0.75',
    width: '1em',
    paddingRight: '0.55em'
  },
  '.cm-completionIcon-property': {
    '&:after': { content: '"#"', fontWeight: '600' }
  },
  '.cm-completionIcon-constant': {
    '&:after': { content: '"•"' }
  },
  '.cm-completionIcon-keyword': {
    '&:after': { content: '"K"', fontSize: '0.7em', fontWeight: '700' }
  },
  '.cm-completionIcon-class': {
    '&:after': { content: '"{}"', fontSize: '0.65em', letterSpacing: '-0.05em' }
  },
  '.cm-completionIcon-namespace': {
    '&:after': { content: '"▣"' }
  },
  '.cm-completionIcon-text': {
    '&:after': { content: '"T"', fontSize: '0.7em', fontWeight: '700' }
  },
  '.cm-completionIcon-type': {
    '&:after': { content: '"τ"' }
  },
  '.cm-completionIcon-function, .cm-completionIcon-method': {
    '&:after': { content: '"ƒ"' }
  },
  '.cm-tooltip.cm-completionInfo': {
    width: 'auto',
    minWidth: '0',
    maxWidth: 'none',
    maxHeight: 'min(40vh, 20rem)',
    overflow: 'auto',
    padding: '0.625rem 0.75rem',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word',
    wordBreak: 'normal',
    fontFamily: uiSans,
    zIndex: '41'
  },
  '.cm-lsp-hover-tooltip, .cm-lsp-documentation': {
    maxWidth: 'min(28rem, 80vw)',
    maxHeight: 'min(40vh, 22rem)',
    overflow: 'auto',
    boxSizing: 'border-box',
    padding: '0.625rem 0.75rem',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    wordBreak: 'break-word',
    lineHeight: '1.45',
    fontSize: '0.8125rem',
    fontFamily: uiSans
  },
  '.cm-tooltip.cm-completionInfo:has(> .cm-lsp-completion-documentation)': {
    padding: '0'
  },
  '.cm-completionInfo > .cm-lsp-completion-documentation': {
    minWidth: '0',
    maxWidth: 'none',
    maxHeight: 'none',
    overflow: 'visible'
  },
  '.cm-lsp-documentation p, .cm-lsp-hover-tooltip p': {
    margin: '0.35rem 0'
  },
  '.cm-lsp-documentation p:first-child, .cm-lsp-hover-tooltip p:first-child': {
    marginTop: '0'
  },
  '.cm-lsp-documentation p:last-child, .cm-lsp-hover-tooltip p:last-child': {
    marginBottom: '0'
  },
  '.cm-lsp-documentation pre, .cm-lsp-hover-tooltip pre, .cm-completionInfo pre': {
    margin: '0.4rem 0',
    padding: '0.4rem 0.5rem',
    maxWidth: '100%',
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    wordBreak: 'break-word',
    borderRadius: '0.375rem',
    fontFamily: uiMono,
    fontSize: '0.75rem',
    lineHeight: '1.4'
  },
  '.cm-lsp-documentation code, .cm-lsp-hover-tooltip code, .cm-completionInfo code, .cm-diagnosticText code':
    {
      fontFamily: uiMono,
      fontSize: '0.75rem',
      padding: '0.05rem 0.3rem',
      borderRadius: '0.25rem',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
      wordBreak: 'break-word'
    },
  '.cm-tooltip-lint': {
    padding: '0.25rem 0',
    margin: '0',
    listStyle: 'none',
    fontFamily: uiSans
  },
  '.cm-diagnostic': {
    maxWidth: 'min(28rem, 80vw)',
    maxHeight: 'min(30vh, 16rem)',
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    padding: '0.4rem 0.75rem 0.4rem 0.65rem',
    margin: '0',
    fontFamily: uiSans,
    fontSize: '0.8125rem',
    lineHeight: '1.45'
  },
  '.cm-diagnosticText': {
    fontFamily: uiSans
  },
  '.cm-diagnosticSource': {
    fontFamily: uiSans,
    fontSize: '0.6875rem',
    marginTop: '0.25rem',
    opacity: '0.65'
  },
  '.cm-diagnosticAction': {
    fontFamily: uiSans,
    fontSize: '0.75rem',
    borderRadius: '0.375rem',
    padding: '0.15rem 0.45rem',
    marginLeft: '0.5rem'
  }
} as const

type ChromePalette = {
  background: string
  foreground: string
  cursor: string
  activeLine: string
  gutter: string
  border: string
  surface: string
  surfaceBorder: string
  hover: string
  text: string
  textHighlighted: string
  textMuted: string
  primary: string
  error: string
  warning: string
  info: string
  shadow: string
  matchStrength: [weak: number, strong: number]
}

/** Salp semantic tokens (taupe neutral, orange primary) with matching hex fallbacks. */
const chromePalette: Record<EditorColorMode, ChromePalette> = {
  light: {
    background: 'var(--salp-editor-background, var(--salp-surface, #ffffff))',
    foreground: 'var(--salp-editor-foreground, var(--salp-text, #4a4441))',
    cursor: 'var(--salp-editor-cursor, var(--salp-color-primary-600, #ea580c))',
    activeLine: 'var(--salp-editor-active-line, var(--salp-surface-elevated, #f4f3f3))',
    gutter: 'var(--salp-editor-gutter, var(--salp-color-neutral-400, #ada6a2))',
    border: 'var(--salp-border, #e8e5e4)',
    surface: 'var(--salp-surface, #ffffff)',
    surfaceBorder: 'var(--salp-border, #e8e5e4)',
    hover: 'var(--salp-surface-elevated, #f4f3f3)',
    text: 'var(--salp-text, #4a4441)',
    textHighlighted: 'var(--salp-text-highlighted, #22201e)',
    textMuted: 'var(--salp-text-muted, #7b716b)',
    primary: 'var(--salp-accent, #f97316)',
    error: 'var(--salp-danger, #dc2626)',
    warning: 'var(--salp-warning, #d97706)',
    info: 'var(--salp-info, #2563eb)',
    shadow: '0 10px 28px rgb(34 32 30 / 0.12), 0 2px 6px rgb(34 32 30 / 0.06)',
    matchStrength: [14, 28]
  },
  dark: {
    background: 'var(--salp-editor-background, var(--salp-surface, #22201e))',
    foreground: 'var(--salp-editor-foreground, var(--salp-text, #e8e5e4))',
    cursor: 'var(--salp-editor-cursor, var(--salp-color-primary-400, #fb923c))',
    activeLine: 'var(--salp-editor-active-line, var(--salp-surface-elevated, #2f2b29))',
    gutter: 'var(--salp-editor-gutter, var(--salp-color-neutral-500, #7b716b))',
    border: 'var(--salp-border, #2f2b29)',
    surface: 'var(--salp-surface, #22201e)',
    surfaceBorder: 'var(--salp-border-accented, #4a4441)',
    hover: 'var(--salp-surface-elevated, #2f2b29)',
    text: 'var(--salp-text, #e8e5e4)',
    textHighlighted: 'var(--salp-text-highlighted, #ffffff)',
    textMuted: 'var(--salp-text-muted, #ada6a2)',
    primary: 'var(--salp-accent, #fb923c)',
    error: 'var(--salp-danger, #f87171)',
    warning: 'var(--salp-warning, #fbbf24)',
    info: 'var(--salp-info, #60a5fa)',
    shadow: '0 16px 40px rgb(0 0 0 / 0.5), 0 2px 8px rgb(0 0 0 / 0.35)',
    matchStrength: [20, 38]
  }
}

function tint(color: string, percent: number): string {
  return `color-mix(in oklab, ${color} ${percent}%, transparent)`
}

/**
 * Bracket pair colors by depth, cycling: amber, magenta and blue stay apart
 * from each other and from punctuation on each scheme's editor background.
 * These are the built-in defaults; themes override them through `editor.brackets`.
 */
const bracketColors: Record<EditorColorMode, readonly string[]> = {
  light: ['#b45309', '#a21caf', '#0369a1'],
  dark: ['#fbbf24', '#e879f9', '#38bdf8']
}
const guideStripes = (p: ChromePalette) =>
  `repeating-linear-gradient(to right, ${tint(p.textMuted, 24)} 0 1px, transparent 1px var(--salp-indent-unit))`
const activeGuide = (p: ChromePalette) => tint(p.textMuted, 70)

/** Change-gutter colors shared with the diff view's tokens. */
const gitColors = {
  added: 'var(--salp-success, #16a34a)',
  modified: 'var(--salp-info, #2563eb)',
  deleted: 'var(--salp-danger, #dc2626)'
}

/** Inline diff card geometry; `text` is where code inside the card starts (CM lines pad 6px). */
const peek = {
  gap: '0.375rem',
  left: '0.25rem',
  right: '0.75rem',
  radius: '10px',
  text: 'calc(6px + 0.625rem)'
}
const peekBorder = (p: ChromePalette) => `var(--salp-island-border, ${p.border})`

function chromeTheme(mode: EditorColorMode): Extension {
  const p = chromePalette[mode]
  const selection = `${editorSelectionBackground[mode]} !important`
  const [weak, strong] = p.matchStrength
  const popover = {
    backgroundColor: p.surface,
    color: p.text,
    border: `1px solid ${p.surfaceBorder}`,
    boxShadow: p.shadow
  }
  return EditorView.theme(
    {
      '&': {
        color: p.foreground,
        backgroundColor: p.background
      },
      '.cm-content': {
        caretColor: p.cursor
      },
      '&.cm-focused .cm-cursor, .cm-dropCursor': {
        borderLeftColor: p.cursor
      },
      '& .cm-selectionBackground': {
        backgroundColor: selection
      },
      '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
        backgroundColor: selection
      },
      '& .cm-content ::selection, & .cm-content::selection': {
        backgroundColor: selection
      },
      '.cm-selectionMatch': {
        backgroundColor: tint(p.primary, weak)
      },
      '.cm-matchingBracket, .cm-nonmatchingBracket': {
        backgroundColor: tint(p.primary, weak),
        outline: `1px solid ${tint(p.primary, strong + 12)}`
      },
      '&.cm-focused .cm-matchingBracket': {
        backgroundColor: tint(p.primary, weak)
      },
      '&.cm-focused .cm-nonmatchingBracket': {
        backgroundColor: tint(p.error, weak),
        outline: `1px solid ${tint(p.error, strong + 12)}`
      },
      '.cm-searchMatch': {
        backgroundColor: tint(p.primary, weak),
        outline: 'none'
      },
      '.cm-searchMatch.cm-searchMatch-selected': {
        backgroundColor: tint(p.primary, strong)
      },
      '.cm-activeLine': {
        // CodeMirror draws selections on a layer behind the content. Keep the
        // active-line wash subtle so it cannot hide or noticeably dilute the
        // cursor line's selection background.
        backgroundColor: tint(p.activeLine, 25)
      },
      '.cm-gutters': {
        backgroundColor: p.background,
        color: p.gutter,
        border: 'none'
      },
      // Space before the content lives inside the last gutter's cells, not on
      // \`.cm-gutters\`, so the active-line wash reaches the content unbroken.
      '.cm-gutter:last-child .cm-gutterElement': {
        paddingRight: '0.5rem'
      },
      '.cm-lineNumbers .cm-gutterElement': {
        minWidth: '2.75rem',
        padding: '0 0.25rem 0 0.75rem'
      },
      '.cm-activeLineGutter': {
        backgroundColor: tint(p.activeLine, 25),
        color: p.textHighlighted
      },
      '.cm-foldGutter .cm-gutterElement': {
        color: p.textMuted,
        padding: '0 0.25rem',
        transition: 'color 120ms'
      },
      '.cm-fold-marker-open': {
        opacity: '0',
        transition: 'opacity 120ms'
      },
      '.cm-gutters:hover .cm-fold-marker-open': {
        opacity: '1'
      },
      '.cm-foldGutter .cm-gutterElement:hover': {
        color: p.textHighlighted
      },
      '.cm-foldPlaceholder': {
        backgroundColor: p.hover,
        border: `1px solid ${p.border}`,
        borderRadius: '0.25rem',
        color: p.textMuted,
        padding: '0 0.3rem',
        margin: '0 0.15rem'
      },
      ...tooltipChrome,
      '.cm-tooltip': {
        ...tooltipChrome['.cm-tooltip'],
        ...popover
      },
      '.cm-tooltip.cm-tooltip-autocomplete': {
        ...tooltipChrome['.cm-tooltip.cm-tooltip-autocomplete'],
        backgroundColor: 'transparent',
        border: 'none',
        boxShadow: 'none'
      },
      '.cm-tooltip.cm-tooltip-autocomplete > ul': {
        ...tooltipChrome['.cm-tooltip.cm-tooltip-autocomplete > ul'],
        ...popover
      },
      // Matches native menu items: an elevated wash with highlighted text,
      // while the brand color marks the characters that matched the query.
      '.cm-tooltip-autocomplete ul li[aria-selected]': {
        backgroundColor: p.hover,
        color: p.textHighlighted
      },
      '.cm-tooltip-autocomplete ul li[aria-selected] .cm-completionDetail': {
        color: p.text,
        opacity: '1'
      },
      '.cm-tooltip-autocomplete-disabled ul li[aria-selected]': {
        backgroundColor: tint(p.hover, 60),
        color: p.textMuted
      },
      '.cm-completionMatchedText': {
        color: p.primary,
        textDecoration: 'none',
        fontWeight: '600'
      },
      '.cm-completionIcon': {
        ...tooltipChrome['.cm-completionIcon'],
        color: p.textMuted
      },
      '.cm-completionInfo-loading': {
        color: p.textMuted
      },
      '.cm-lsp-documentation pre, .cm-lsp-hover-tooltip pre, .cm-completionInfo pre': {
        ...tooltipChrome[
          '.cm-lsp-documentation pre, .cm-lsp-hover-tooltip pre, .cm-completionInfo pre'
        ],
        backgroundColor: p.hover,
        color: p.text
      },
      '.cm-lsp-documentation code, .cm-lsp-hover-tooltip code, .cm-completionInfo code, .cm-diagnosticText code':
        {
          ...tooltipChrome[
            '.cm-lsp-documentation code, .cm-lsp-hover-tooltip code, .cm-completionInfo code, .cm-diagnosticText code'
          ],
          backgroundColor: p.hover,
          color: p.textHighlighted
        },
      '.cm-diagnostic-error': {
        borderLeft: `3px solid ${p.error}`
      },
      '.cm-diagnostic-warning': {
        borderLeft: `3px solid ${p.warning}`
      },
      '.cm-diagnostic-info': {
        borderLeft: `3px solid ${p.info}`
      },
      '.cm-diagnostic-hint': {
        borderLeft: `3px solid ${p.primary}`
      },
      '.cm-diagnosticAction': {
        ...tooltipChrome['.cm-diagnosticAction'],
        backgroundColor: tint(p.primary, strong - 10),
        color: p.textHighlighted
      },
      // Guides paint behind each line's content box; `--salp-indent-unit` is in `ch`.
      '.cm-salp-guides': {
        backgroundImage: guideStripes(p),
        backgroundSize: 'calc(var(--salp-guides) * var(--salp-indent-unit)) 100%',
        backgroundRepeat: 'no-repeat',
        backgroundOrigin: 'content-box'
      },
      '.cm-salp-guides.cm-salp-guides-active': {
        backgroundImage: `linear-gradient(${activeGuide(p)}, ${activeGuide(p)}), ${guideStripes(p)}`,
        backgroundSize: '1px 100%, calc(var(--salp-guides) * var(--salp-indent-unit)) 100%',
        backgroundPosition: 'calc(var(--salp-guide-active) * var(--salp-indent-unit)) 0, 0 0'
      },
      ...Object.fromEntries(
        bracketColors[mode].map((color, depth) => [
          `.cm-salp-bracket-${depth}, .cm-salp-bracket-${depth} > span`,
          { color: `var(--salp-editor-bracket-${depth + 1}, ${color})` }
        ])
      ),
      '.cm-salp-bracket-unmatched, .cm-salp-bracket-unmatched > span': {
        color: `var(--salp-editor-bracket-unmatched, ${p.error})`
      },
      '.cm-panels.cm-panels-top': {
        backgroundColor: p.background,
        borderBottom: `1px solid ${p.border}`
      },
      '.cm-salp-sticky': {
        position: 'absolute',
        insetInline: '0',
        zIndex: '3',
        overflow: 'hidden',
        backgroundColor: p.background,
        boxShadow: `0 1px 0 ${p.border}, 0 4px 8px -6px rgb(0 0 0 / 0.35)`
      },
      '.cm-salp-sticky-row': {
        display: 'flex',
        cursor: 'pointer',
        backgroundColor: p.background
      },
      '.cm-salp-sticky-row:hover': { backgroundColor: p.hover },
      '.cm-salp-sticky-gutter': {
        flexShrink: '0',
        boxSizing: 'border-box',
        textAlign: 'right',
        color: p.gutter,
        fontVariantNumeric: 'tabular-nums'
      },
      '.cm-salp-sticky-code': { flex: '1', minWidth: '0', overflow: 'hidden' },
      '.cm-salp-sticky-code > .cm-line': { whiteSpace: 'pre', width: 'max-content' },
      // A 3px bar painted as an inset shadow; the cell keeps the gap before the text.
      '.cm-salp-git-gutter .cm-gutterElement': {
        boxSizing: 'content-box',
        width: '3px',
        padding: '0 0.375rem 0 0 !important'
      },
      '.cm-salp-git-gutter .cm-salp-git-added': {
        boxShadow: `inset 3px 0 ${gitColors.added}`
      },
      '.cm-salp-git-gutter .cm-salp-git-modified': {
        boxShadow: `inset 3px 0 ${gitColors.modified}`
      },
      // Removed lines sit between two lines: a small wedge on the next line's top edge.
      '.cm-salp-git-gutter .cm-salp-git-deleted': { position: 'relative' },
      '.cm-salp-git-gutter .cm-salp-git-deleted::before': {
        content: '""',
        position: 'absolute',
        top: '-4px',
        left: '0',
        borderTop: '4px solid transparent',
        borderBottom: '4px solid transparent',
        borderLeft: `5px solid ${gitColors.deleted}`
      },
      // Markers open the inline diff; a wider bar on hover shows they are clickable.
      '.cm-salp-git-gutter .cm-salp-git-added, .cm-salp-git-gutter .cm-salp-git-modified, .cm-salp-git-gutter .cm-salp-git-deleted':
        { cursor: 'pointer' },
      '.cm-salp-git-gutter .cm-salp-git-added:hover': {
        boxShadow: `inset 5px 0 ${gitColors.added}`
      },
      '.cm-salp-git-gutter .cm-salp-git-modified:hover': {
        boxShadow: `inset 5px 0 ${gitColors.modified}`
      },
      // Inline diff: a Salp panel card around the change. The widget draws its top
      // (title row and removed lines); each current line draws its slice of the
      // card behind its text, and the last one closes it. Spacing is padding, not
      // margin, so block heights stay in step with the gutter.
      '.cm-salp-git-peek': { padding: `${peek.gap} ${peek.right} 0 ${peek.left}` },
      '.cm-salp-git-peek:not(.cm-salp-git-peek-open)': { paddingBottom: peek.gap },
      '.cm-salp-git-peek-card': {
        overflow: 'hidden',
        border: `1px solid ${peekBorder(p)}`,
        borderRadius: peek.radius,
        backgroundColor: p.background
      },
      '.cm-salp-git-peek-open .cm-salp-git-peek-card': {
        borderBottom: 'none',
        borderRadius: `${peek.radius} ${peek.radius} 0 0`
      },
      '.cm-line.cm-salp-git-peek-inserted': {
        position: 'relative',
        zIndex: '0',
        paddingLeft: peek.text
      },
      '.cm-line.cm-salp-git-peek-inserted::before': {
        content: '""',
        position: 'absolute',
        inset: `0 ${peek.right} 0 ${peek.left}`,
        zIndex: '-1',
        pointerEvents: 'none',
        borderInline: `1px solid ${peekBorder(p)}`,
        backgroundColor: tint(gitColors.added, 9)
      },
      '.cm-line.cm-salp-git-peek-last': { paddingBottom: peek.gap },
      '.cm-line.cm-salp-git-peek-last::before': {
        bottom: peek.gap,
        borderBottom: `1px solid ${peekBorder(p)}`,
        borderRadius: `0 0 ${peek.radius} ${peek.radius}`
      },
      // The frame already marks the line; a full-width active-line band would cross it.
      '.cm-activeLine.cm-salp-git-peek-inserted': { backgroundColor: 'transparent' },
      '.cm-salp-git-peek-header': {
        display: 'flex',
        alignItems: 'center',
        gap: '0.5rem',
        minHeight: '2.25rem',
        padding: '0 0.375rem 0 0.625rem',
        fontFamily: uiSans,
        fontSize: '0.75rem',
        lineHeight: '1rem',
        color: p.textMuted,
        userSelect: 'none'
      },
      '.cm-salp-git-peek-kind': {
        padding: '0.125rem 0.375rem',
        borderRadius: '0.25rem',
        fontSize: '0.6875rem',
        fontWeight: '500',
        color: 'var(--salp-peek-color)',
        backgroundColor: 'color-mix(in srgb, var(--salp-peek-color) 12%, transparent)'
      },
      '.cm-salp-git-peek-kind-added': { '--salp-peek-color': gitColors.added },
      '.cm-salp-git-peek-kind-modified': { '--salp-peek-color': gitColors.modified },
      '.cm-salp-git-peek-kind-deleted': { '--salp-peek-color': gitColors.deleted },
      '.cm-salp-git-peek-position': { fontVariantNumeric: 'tabular-nums' },
      '.cm-salp-git-peek-stats': {
        display: 'flex',
        gap: '0.375rem',
        paddingLeft: '0.5rem',
        borderLeft: `1px solid ${p.surfaceBorder}`,
        fontFamily: uiMono,
        fontSize: '0.6875rem',
        fontWeight: '500',
        fontVariantNumeric: 'tabular-nums'
      },
      '.cm-salp-git-peek-count-added': { color: gitColors.added },
      '.cm-salp-git-peek-count-removed': { color: gitColors.deleted },
      '.cm-salp-git-peek-actions': { display: 'flex', gap: '0.125rem', marginLeft: 'auto' },
      // Ghost toolbar buttons (xs), as in Salp panel title rows.
      '.cm-salp-git-peek-button': {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '1.5rem',
        height: '1.5rem',
        padding: '0',
        border: 'none',
        borderRadius: '0.375rem',
        background: 'transparent',
        color: p.textMuted,
        cursor: 'pointer',
        transition: 'background-color 120ms, color 120ms, box-shadow 120ms'
      },
      '.cm-salp-git-peek-button svg': { width: '0.875rem', height: '0.875rem' },
      '.cm-salp-git-peek-button:hover:not(:disabled)': {
        backgroundColor: `var(--salp-state-frost-hover, ${tint(p.textMuted, 14)})`,
        boxShadow: 'var(--salp-state-frost-edge, none), var(--salp-shadow-raised, none)',
        color: p.textHighlighted
      },
      '.cm-salp-git-peek-button:focus-visible': {
        outline: `2px solid ${p.primary}`,
        outlineOffset: '-2px'
      },
      '.cm-salp-git-peek-button:disabled': { opacity: '0.55', cursor: 'default' },
      // Inside the card, so its text sits where the current lines' text does.
      '.cm-line.cm-salp-git-peek-deleted': {
        paddingLeft: `calc(${peek.text} - ${peek.left} - 1px)`,
        backgroundColor: tint(gitColors.deleted, 10)
      },
      '.cm-salp-git-peek-deletedText': {
        backgroundColor: tint(gitColors.deleted, 26),
        borderRadius: '0.1875rem'
      },
      '.cm-salp-git-peek-more': {
        padding: `0.25rem 0.5rem 0.25rem calc(${peek.text} - ${peek.left} - 1px)`,
        fontFamily: uiSans,
        fontSize: '0.75rem',
        color: p.textMuted
      },
      '.cm-salp-git-peek-insertedText': {
        backgroundColor: tint(gitColors.added, 24),
        borderRadius: '0.1875rem'
      }
    },
    { dark: mode === 'dark' }
  )
}

const lightChrome = chromeTheme('light')
const darkChrome = chromeTheme('dark')

export function editorThemeExtension(themeOrMode: EditorTheme | EditorColorMode): Extension {
  const mode = typeof themeOrMode === 'string' ? themeOrMode : themeOrMode.mode
  return mode === 'dark'
    ? [syntaxHighlighting(darkSyntax, { fallback: true }), darkChrome]
    : [syntaxHighlighting(lightSyntax, { fallback: true }), lightChrome]
}

export function resolveDocumentColorMode(): EditorColorMode {
  if (typeof document === 'undefined') {
    return 'light'
  }

  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}
