import { createEffect, createRoot, untrack } from '@solidjs/signals'
import { StateEffect, type Extension } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  gutter,
  hoverTooltip,
  keymap,
  type ViewUpdate
} from '@codemirror/view'

import type { ScriptDebugger } from './scriptDebugger'

type MarkerState = 'verified' | 'pending' | 'inactive'

class BreakpointMarker extends GutterMarker {
  constructor(
    readonly state: MarkerState,
    readonly paused: boolean,
    readonly message?: string
  ) {
    super()
  }

  override eq(other: BreakpointMarker) {
    return (
      this.state === other.state && this.paused === other.paused && this.message === other.message
    )
  }

  override toDOM() {
    const el = document.createElement('span')
    el.className = `cm-debugger-marker cm-debugger-breakpoint cm-debugger-${this.state}${this.paused ? ' cm-debugger-here' : ''}`
    el.title =
      this.state === 'verified'
        ? 'Breakpoint (click to remove)'
        : this.state === 'inactive'
          ? 'Breakpoint (breakpoints are deactivated)'
          : (this.message ?? 'Breakpoint is pending until Minecraft is connected')
    return el
  }
}
class ExecutionMarker extends GutterMarker {
  override eq() {
    return true
  }

  override toDOM() {
    const el = document.createElement('span')
    el.className = 'cm-debugger-marker cm-debugger-arrow'
    el.title = 'Paused here'
    return el
  }
}
const executionMarker = new ExecutionMarker()
const JS_KEYWORDS = new Set([
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'export',
  'extends',
  'finally',
  'for',
  'function',
  'if',
  'import',
  'in',
  'instanceof',
  'let',
  'new',
  'return',
  'super',
  'switch',
  'throw',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
  'await',
  'interface'
])

/**
 * The identifier or member chain (`world.players.length`) ending at the hovered word. `null` after
 * a call or an index: running those could change the world, and without them the name alone would
 * be another variable.
 */
export function expressionAt(
  text: string,
  offset: number
): { from: number; to: number; expression: string } | null {
  const word = /[\w$]/
  if (!word.test(text[offset] ?? '') && !word.test(text[offset - 1] ?? '')) return null
  let to = offset
  while (word.test(text[to] ?? '')) to++
  let from = offset
  let name = ''
  let expression = ''
  for (let end = to, link = ''; ;) {
    from = Math.min(from, end)
    while (from > 0 && (word.test(text[from - 1]!) || text[from - 1] === '#')) from--
    name = text.slice(from, end)
    if (!name || /^\d/.test(name)) return null
    expression = `${name}${link}${expression}`
    const before = text.slice(0, from)
    const access = before.endsWith('...') ? null : /[?!]?\.$/.exec(before)?.[0]
    if (!access) break
    // TypeScript's `!` isn't part of what runs.
    link = access.replace('!', '')
    end = from - access.length
  }
  // Only the first name can be a keyword; `event.type` and `map.delete` are properties.
  if (JS_KEYWORDS.has(name)) return null
  return { from, to, expression }
}

export function debuggerExtension(session: ScriptDebugger, path: string): Extension {
  const refresh = StateEffect.define<null>()
  const pausedHere = () => session.status() === 'paused' && session.sourcePath() === path
  const pausedLine = () => (pausedHere() ? session.selectedFrame()?.line : undefined)

  return [
    keymap.of([
      {
        key: 'F9',
        run: view => {
          session.toggleBreakpoint(
            path,
            view.state.doc.lineAt(view.state.selection.main.head).number
          )
          return true
        }
      }
    ]),
    gutter({
      class: 'cm-debugger-gutter',
      initialSpacer: () => new BreakpointMarker('pending', false),
      lineMarker: (view, block) => {
        const number = view.state.doc.lineAt(block.from).number
        const here = pausedLine() === number
        if (!session.breakpoints()[path]?.includes(number)) return here ? executionMarker : null
        const state: MarkerState = !session.breakpointsActive()
          ? 'inactive'
          : session.verified()[path]?.includes(number)
            ? 'verified'
            : 'pending'
        return new BreakpointMarker(state, here, session.breakpointMessages()[path]?.[number])
      },
      lineMarkerChange: update => update.transactions.some(t => t.effects.some(e => e.is(refresh))),
      domEventHandlers: {
        mousedown: (view, block, event) => {
          if (!(event instanceof MouseEvent) || event.button !== 0) return false
          session.toggleBreakpoint(path, view.state.doc.lineAt(block.from).number)
          return true
        }
      }
    }),
    hoverTooltip(
      async (view, pos) => {
        if (!pausedHere()) return null
        const line = view.state.doc.lineAt(pos)
        const found = expressionAt(line.text, pos - line.from)
        if (!found) return null
        try {
          const result = await session.evaluate(
            found.expression,
            session.selectedFrame()?.id,
            'hover'
          )
          if (!pausedHere()) return null
          return {
            pos: line.from + found.from,
            end: line.from + found.to,
            above: true,
            create: () => {
              const dom = document.createElement('div')
              dom.className = 'cm-debugger-hover'
              const name = dom.appendChild(document.createElement('span'))
              name.className = 'cm-debugger-hover-name'
              name.textContent = found.expression
              const value = dom.appendChild(document.createElement('span'))
              value.className = 'cm-debugger-hover-value'
              value.textContent = result.value
              if (result.type) {
                const type = dom.appendChild(document.createElement('span'))
                type.className = 'cm-debugger-hover-type'
                type.textContent = result.type
              }
              return { dom }
            }
          }
        } catch {
          return null
        }
      },
      { hoverTime: 350 }
    ),
    ViewPlugin.fromClass(
      class {
        decorations = Decoration.none
        stop: () => void
        stopReveal: () => void
        localLines = [...(session.breakpoints()[path] ?? [])]
        destroyed = false
        scheduled = false
        constructor(readonly view: EditorView) {
          this.updateDecoration()
          this.stop = createRoot(dispose => {
            createEffect(
              () =>
                [
                  session.breakpoints(),
                  session.verified(),
                  session.breakpointMessages(),
                  session.breakpointsActive(),
                  session.selectedFrame(),
                  session.sourcePath(),
                  session.status()
                ] as const,
              ([breakpoints]) =>
                untrack(() => {
                  this.localLines = [...(breakpoints[path] ?? [])]
                  view.dispatch({ effects: refresh.of(null) })
                })
            )
            return dispose
          })
          this.stopReveal = createRoot(dispose => {
            createEffect(pausedLine, line =>
              untrack(() => {
                if (line && line <= view.state.doc.lines)
                  view.dispatch({
                    effects: EditorView.scrollIntoView(view.state.doc.line(line).from, {
                      y: 'center'
                    })
                  })
              })
            )
            return dispose
          })
        }

        updateDecoration() {
          const number = pausedLine()
          this.decorations =
            number && number > 0 && number <= this.view.state.doc.lines
              ? Decoration.set([
                  Decoration.line({ class: 'cm-debugger-execution' }).range(
                    this.view.state.doc.line(number).from
                  )
                ])
              : Decoration.none
        }

        update(update: ViewUpdate) {
          if (update.docChanged) {
            this.localLines = this.localLines
              .filter(l => l <= update.startState.doc.lines)
              .map(
                l =>
                  update.state.doc.lineAt(update.changes.mapPos(update.startState.doc.line(l).from))
                    .number
              )
            // Coalesce immediate edits and publish after CodeMirror finishes updating.
            if (!this.scheduled) {
              this.scheduled = true
              queueMicrotask(() => {
                this.scheduled = false
                if (
                  !this.destroyed &&
                  this.localLines.join() !== (session.breakpoints()[path] ?? []).join()
                ) {
                  session.setBreakpoints(path, this.localLines)
                }
              })
            }
          }
          this.updateDecoration()
        }

        destroy() {
          this.destroyed = true
          this.stop()
          this.stopReveal()
        }
      },
      { decorations: value => value.decorations }
    ),
    EditorView.baseTheme({
      '.cm-debugger-gutter': { width: '16px' },
      '.cm-debugger-gutter .cm-gutterElement': {
        cursor: 'pointer',
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
      },
      // Faint preview dot on hover, like other editors' breakpoint gutters.
      '.cm-debugger-gutter .cm-gutterElement:hover:not(:has(.cm-debugger-breakpoint))::before': {
        content: '""',
        width: '9px',
        height: '9px',
        borderRadius: '50%',
        backgroundColor: 'rgb(229 72 77 / 0.35)'
      },
      '.cm-debugger-marker': {
        display: 'block',
        width: '9px',
        height: '9px',
        borderRadius: '50%',
        boxSizing: 'border-box'
      },
      '.cm-debugger-verified': {
        backgroundColor: '#e5484d',
        boxShadow: '0 0 0 1px rgb(229 72 77 / 0.25)'
      },
      '.cm-debugger-pending': {
        border: '1.5px solid #e5484d',
        backgroundColor: 'rgb(229 72 77 / 0.15)'
      },
      '.cm-debugger-inactive': { border: '1.5px solid #8b8d98', backgroundColor: 'transparent' },
      '.cm-debugger-here': { outline: '2px solid #f5b83d', outlineOffset: '1px' },
      '.cm-debugger-arrow': {
        width: '0',
        height: '0',
        borderRadius: '0',
        borderTop: '5px solid transparent',
        borderBottom: '5px solid transparent',
        borderLeft: '8px solid #f5b83d'
      },
      '.cm-debugger-execution': {
        backgroundColor: 'rgb(245 184 61 / 0.16)',
        boxShadow: 'inset 2px 0 0 #f5b83d'
      },
      '.cm-debugger-hover': {
        display: 'flex',
        alignItems: 'baseline',
        gap: '6px',
        padding: '3px 8px',
        fontFamily: 'var(--font-mono, ui-monospace, monospace)',
        fontSize: '12px',
        maxWidth: '480px'
      },
      '.cm-debugger-hover-name': { opacity: '0.7' },
      '.cm-debugger-hover-value': {
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        color: '#5eb1ef'
      },
      '.cm-debugger-hover-type': { opacity: '0.5', fontSize: '11px' }
    })
  ]
}
