import { createEffect, createRoot, untrack } from '@solidjs/signals'
import {
  defineColor,
  defineMark,
  installStyle,
  mainRange,
  MarkBuffer,
  MarkSet,
  markValue,
  paintOf
} from '@salpland/pegea'
import type { HoverSection } from '@salpland/pegea-lsp'
import { renderPausedValue } from '../../../solid/editor/EditorPopups'
import type { EditorFeature } from '../codeEditor/types'
import type { ScriptDebugger } from './scriptDebugger'

const CSS_TEXT = `
.salp-code{
  --salp-code-breakpoint:#e5484d;--salp-code-breakpoint-inactive:#8b8d98;
  --salp-code-breakpoint-hint:rgb(229 72 77/.35);--salp-code-paused:#f5b83d;--salp-code-paused-line:rgb(245 184 61/.16)
}
`

const PAUSED = defineColor('paused')
const HINT = paintOf(defineColor('breakpoint-hint'))
const icon = (color: number, character: string) =>
  markValue(defineMark({ place: 'icon', paint: paintOf(color), icon: character }), 0)
const BREAKPOINT = defineColor('breakpoint')
const VERIFIED = icon(BREAKPOINT, '●')
const PENDING = icon(BREAKPOINT, '○')
const INACTIVE = icon(defineColor('breakpoint-inactive'), '○')
/** A breakpoint that the script stopped at. */
const REACHED = icon(PAUSED, '●')
const ARROW = icon(PAUSED, '▶')
const PAUSED_LINE = markValue(
  defineMark({ place: 'line', paint: paintOf(defineColor('paused-line')) }),
  0
)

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

/** Shows breakpoints in the gutter, where a script stopped, and values under the pointer. */
export const debuggerFeature =
  (session: ScriptDebugger, path: string): EditorFeature =>
  ({ view, document, model, hovers }) => {
    installStyle(CSS_TEXT)
    const lines = () => session.breakpoints()[path] ?? []
    const isPausedHere = () => session.status() === 'paused' && session.sourcePath() === path
    /** Counts from 1, like all lines of the debugger. */
    const pausedLine = () => (isPausedHere() ? session.selectedFrame()?.line : undefined)

    /** The document moves the breakpoints along with their lines. */
    const breakpoints = new MarkSet()
    const paused = new MarkSet()
    const found = new MarkBuffer()

    const show = () => {
      const { text } = document
      const here = pausedLine()
      const verified = session.verified()[path]
      const shown = lines()
        .filter(line => line >= 1 && line <= text.lines)
        .sort((a, b) => a - b)
      const starts = shown.map(line => text.lineStart(line - 1))
      breakpoints.set(
        starts,
        starts,
        shown.map(line => {
          if (line === here) return REACHED
          if (!session.breakpointsActive()) return INACTIVE
          return verified?.includes(line) ? VERIFIED : PENDING
        })
      )
      if (here && here <= text.lines) {
        const { from, to } = text.line(here - 1)
        if (shown.includes(here)) paused.set([from], [to], [PAUSED_LINE])
        else paused.set([from, from], [to, to], [PAUSED_LINE, ARROW])
      } else paused.clear()
    }

    /** Tells the debugger where the breakpoints are after edits. */
    let isQueued = false
    let isStopped = false
    const publish = () => {
      isQueued = false
      if (isStopped) return
      const { text } = document
      found.clear()
      breakpoints.collect(0, text.length, found)
      const moved: number[] = []
      for (let index = 0; index < found.length; index++) {
        const line = text.lineAt(found.from[index]!) + 1
        // Lines that were joined have one breakpoint.
        if (moved.at(-1) !== line) moved.push(line)
      }
      const known = lines()
      if (moved.length !== known.length || moved.some(line => !known.includes(line)))
        session.setBreakpoints(path, moved)
    }

    const toggle = (line: number) => session.toggleBreakpoint(path, line + 1)
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'F9' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)
        return false
      toggle(model.text.lineAt(mainRange(model.selection).head))
      return true
    }
    const onClick = (line: number, part: string) => {
      if (part !== 'icon') return false
      toggle(line)
      return true
    }
    /** Says what a breakpoint is waiting for. */
    const onPointer = ({ clientX, clientY }: PointerEvent) => {
      const line =
        view.gutterPartAt(clientX) === 'icon'
          ? document.text.lineAt(view.positionAt(clientX, clientY)) + 1
          : 0
      const title = line ? describe(line) : ''
      if (view.canvas.title !== title) view.canvas.title = title
    }
    const describe = (line: number): string => {
      if (!lines().includes(line)) return line === pausedLine() ? 'Paused here' : 'Add breakpoint'
      if (!session.breakpointsActive()) return 'Breakpoint (breakpoints are deactivated)'
      if (session.verified()[path]?.includes(line)) return 'Breakpoint (click to remove)'
      return (
        session.breakpointMessages()[path]?.[line] ??
        'Breakpoint is pending until Minecraft is connected'
      )
    }

    let dismissValue: (() => void) | undefined
    const explain = async (position: number): Promise<HoverSection | null> => {
      if (!isPausedHere()) return null
      const { text } = document
      const { from, to } = text.line(text.lineAt(position))
      const target = expressionAt(text.slice(from, to), position - from)
      if (!target) return null
      const inspection = session.inspectionVersion()
      const current = () =>
        !isStopped && isPausedHere() && session.inspectionVersion() === inspection
      const frame = session.selectedFrame()?.id
      const result = await session.evaluate(target.expression, frame, 'hover').catch(() => null)
      if (!result || !current()) return null
      return {
        from: from + target.from,
        to: from + target.to,
        mount(element, hide) {
          // A server explanation may have taken longer than the evaluation.
          if (!current()) return null
          const dispose = renderPausedValue(element, target.expression, result.value, result.type)
          dismissValue = hide
          return () => {
            dismissValue = undefined
            dispose()
          }
        }
      }
    }

    const { gutterHint } = view
    view.gutterHint = { paint: HINT, icon: '●' }
    view.keyHandlers.push(onKey)
    view.gutterHandlers.push(onClick)
    view.canvas.addEventListener('pointermove', onPointer)
    hovers.add(explain)
    const cleanups = [
      document.track(breakpoints),
      document.track(paused),
      view.showMarks(paused),
      view.showMarks(breakpoints),
      document.subscribe(({ changes }) => {
        if (isQueued || !changes.length || !breakpoints.length) return
        isQueued = true
        queueMicrotask(publish)
      }),
      createRoot(dispose => {
        createEffect(
          () => [
            session.breakpoints(),
            session.verified(),
            session.breakpointsActive(),
            pausedLine()
          ],
          () => untrack(show)
        )
        createEffect(
          () => isPausedHere() && session.inspectionVersion(),
          () => dismissValue?.()
        )
        createEffect(pausedLine, line => {
          const { text } = document
          if (line && line <= text.lines) view.reveal(text.lineStart(line - 1))
        })
        return dispose
      })
    ]
    return () => {
      isStopped = true
      dismissValue?.()
      for (const cleanup of cleanups) cleanup()
      hovers.delete(explain)
      view.canvas.removeEventListener('pointermove', onPointer)
      view.canvas.title = ''
      view.gutterHandlers.splice(view.gutterHandlers.indexOf(onClick), 1)
      view.keyHandlers.splice(view.keyHandlers.indexOf(onKey), 1)
      view.gutterHint = gutterHint
      view.requestRender()
    }
  }
