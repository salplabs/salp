import {
  defineColor,
  defineMark,
  mainRange,
  markValue,
  MarkSet,
  paintOf,
  rangeFrom,
  rangeTo,
  singleSelection,
  type Selection
} from '@salpland/pegea'
import { linkedEditing } from '@salpland/pegea/extensions/linkedEditing'
import { pause } from '@salpland/pegea/extensions/pause'
import type * as lsp from 'vscode-languageserver-protocol'
import type { LanguageClient, LanguageFeatures } from './client'
import { AfterPause } from './afterPause'
import { showDefinitions } from './definitionLinks'
import { LONGEST_EXAMINED } from './documents'
import { ServerLabels } from './labels'
import { offsetOf, positionOf, rangeOf } from './positions'
import type { Call } from './connection'

const same = markValue(defineMark({ place: 'text', paint: paintOf(defineColor('same-text')) }), 0)
const fix = markValue(
  defineMark({ place: 'icon', icon: '✦', paint: paintOf(defineColor('warning')) }),
  0
)

/** Server data which can wait until after attaching the editor. */
export class Local {
  private readonly cleanups: (() => void)[] = []
  fixAt = -1
  private chain: Selection[] = []
  private selecting?: Call<'textDocument/selectionRange'>
  private stopLink?: () => void
  constructor(
    private readonly editor: LanguageFeatures,
    private readonly client: LanguageClient
  ) {
    const { view, file, options } = editor
    const { model } = view
    const { connection, diagnostics } = client
    const caps = connection.capabilities!
    const textDocument = { uri: file.uri }
    if (options.onStarted) this.cleanups.push(options.onStarted())
    const labels = new ServerLabels(view, file, connection)
    this.cleanups.push(() => labels.dispose())
    if (caps.definitionProvider) this.cleanups.push(showDefinitions(editor, client))
    let folds: Map<number, number> | undefined
    if (caps.foldingRangeProvider && view.options.folding !== false) {
      const load = new AfterPause<lsp.FoldingRange[] | null>(
        file,
        450,
        () => connection.request('textDocument/foldingRange', { textDocument }),
        (text, result) => {
          folds = new Map()
          for (const { startLine, endLine } of result ?? [])
            if (startLine >= 0 && endLine > startLine && endLine < text.lines)
              folds.set(startLine, endLine - startLine)
          view.requestRender()
        },
        undefined,
        LONGEST_EXAMINED
      )
      view.foldSource = line => folds?.get(line) ?? 0
      this.cleanups.push(() => {
        load.dispose()
        view.foldSource = undefined
      })
    }
    if (
      !caps.documentHighlightProvider &&
      !caps.codeActionProvider &&
      !caps.selectionRangeProvider &&
      !caps.linkedEditingRangeProvider &&
      !caps.foldingRangeProvider
    )
      return
    let dismissed: Selection | undefined
    const marks = new MarkSet()
    const fixes = new MarkSet()
    let problem = -1
    const check = pause(signal => {
      const { selection, text } = model
      if (selection.ranges.length !== 1 || view.input.composing) return
      const { head, anchor } = mainRange(selection)
      const position = positionOf(text, head)
      const at = { textDocument, position }
      const wait = async <T>(call: {
        orUndefined(signal: AbortSignal): Promise<T | undefined>
      }) => {
        const answer = await call.orUndefined(signal)
        return signal.aborted || model.text !== text || model.selection !== selection
          ? undefined
          : answer
      }
      if (
        caps.documentHighlightProvider &&
        anchor === head &&
        /\w/.test(text.slice(Math.max(0, head - 1), Math.min(text.length, head + 1)))
      ) {
        void wait(connection.request('textDocument/documentHighlight', at)).then(found => {
          if (!found?.length || signal.aborted) return
          found.sort(
            (a, b) =>
              a.range.start.line - b.range.start.line ||
              a.range.start.character - b.range.start.character
          )
          marks.set(
            Int32Array.from(found, m => offsetOf(text, m.range.start)),
            Int32Array.from(found, m => offsetOf(text, m.range.end)),
            new Int32Array(found.length).fill(same)
          )
        })
      }
      if (
        caps.linkedEditingRangeProvider &&
        options.linkedEditing &&
        dismissed !== selection &&
        !model.extendEdit &&
        !view.options.readOnly &&
        !editor.snippets.isActive &&
        /\b(?:temp|t)\.\w*$/i.test(text.slice(Math.max(0, head - 263), head))
      ) {
        void wait(connection.request('textDocument/linkedEditingRange', at)).then(answer => {
          if (
            !answer?.ranges.length ||
            signal.aborted ||
            dismissed === selection ||
            !options.linkedEditing
          )
            return
          const first = answer.ranges[0]!
          this.stopLink?.()
          this.stopLink = view.use(
            linkedEditing(
              Int32Array.from(answer.ranges, r => offsetOf(text, r.start)).sort(),
              offsetOf(text, first.end) - offsetOf(text, first.start),
              () => editor.snippets.isActive
            )
          )
        })
      }
      if (caps.codeActionProvider && options.quickFix) {
        const problems = diagnostics.of(file).forServer(head, head)
        if (problems.length)
          void wait(
            connection.request('textDocument/codeAction', {
              textDocument,
              range: rangeOf(text, head, head),
              context: { diagnostics: problems, only: ['quickfix'] }
            })
          ).then(actions => {
            if (
              signal.aborted ||
              !actions?.some(a => {
                if ('disabled' in a && a.disabled) return false
                if (
                  'kind' in a &&
                  a.kind &&
                  a.kind !== 'quickfix' &&
                  !a.kind.startsWith('quickfix.')
                )
                  return false
                if (a.command) return true
                if (!('edit' in a) || !a.edit) return false
                const { changes, documentChanges } = a.edit
                if (changes) for (const uri in changes) if (changes[uri]?.length) return true
                return documentChanges?.some(c => !('edits' in c) || c.edits.length)
              })
            )
              return
            this.fixAt = head
            problem = position.line
            fixes.set([head], [head], [fix])
          })
      }
    })
    const refresh = () => {
      if (marks.length) marks.clear()
      if (fixes.length) fixes.clear()
      problem = -1
      this.fixAt = -1
      check(180)
    }
    const clicked = (line: number, part: string) => {
      if (line !== problem || part !== 'icon') return false
      const { head } = mainRange(model.selection)
      options.quickFix!(head, head)
      return true
    }
    view.gutterHandlers.push(clicked)
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismissed = model.selection
      if (
        !caps.selectionRangeProvider ||
        !e.altKey ||
        !e.shiftKey ||
        !['ArrowRight', 'ArrowLeft'].includes(e.key)
      )
        return false
      void this.select(e.key === 'ArrowRight')
      return true
    }
    view.keyHandlers.push(key)
    this.cleanups.push(
      view.showMarks(marks),
      view.showMarks(fixes),
      model.subscribe(({ changes }) => {
        if (changes.length) {
          folds = undefined
          this.chain.length = 0
        }
        this.selecting?.cancel()
        if (this.chain.at(-1) !== model.selection) this.chain.length = 0
        refresh()
      }),
      diagnostics.subscribe(uri => {
        if (uri === file.uri) refresh()
      }),
      () => {
        check()
        this.selecting?.cancel()
        this.stopLink?.()
        view.keyHandlers.splice(view.keyHandlers.indexOf(key), 1)
        view.gutterHandlers.splice(view.gutterHandlers.indexOf(clicked), 1)
      }
    )
    refresh()
  }
  linked(enabled: boolean) {
    this.editor.options.linkedEditing = enabled
    if (!enabled) this.stopLink?.()
  }
  async select(grow: boolean) {
    const { view, file } = this.editor
    const { model } = view
    const { selection, text } = model
    if (selection.ranges.length !== 1) return
    if (!grow) {
      if (this.chain.length > 1) {
        this.chain.pop()
        model.select(this.chain.at(-1)!)
        view.reveal()
      }
      return
    }
    const range = mainRange(selection)
    this.selecting?.cancel()
    const call = (this.selecting = this.client.connection.request('textDocument/selectionRange', {
      textDocument: { uri: file.uri },
      positions: [positionOf(text, rangeFrom(range))]
    }))
    const result = await call.orUndefined()
    if (call !== this.selecting || model.selection !== selection || text !== model.text) return
    this.selecting = undefined
    for (let item = result?.[0]; item; item = item.parent) {
      const start = offsetOf(text, item.range.start),
        end = offsetOf(text, item.range.end)
      if (
        start <= rangeFrom(range) &&
        end >= rangeTo(range) &&
        end - start > rangeTo(range) - rangeFrom(range)
      ) {
        if (!this.chain.length) this.chain.push(selection)
        const next = singleSelection(start, end)
        this.chain.push(next)
        model.select(next)
        view.reveal()
        break
      }
    }
  }
  dispose() {
    for (const stop of this.cleanups) stop()
  }
}
