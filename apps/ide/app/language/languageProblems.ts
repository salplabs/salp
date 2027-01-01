import { createSignal } from '@solidjs/signals'
import type { Diagnostic } from 'vscode-languageserver-protocol'
import { ProblemTable } from '~/workbench/problems/problemTable'

/** Coalesce diagnostics published during a workspace sweep into one update. */
const FLUSH_MS = 50

/** The problems of the project. The language server's go in here, and others add theirs. */
export function createLanguageProblems() {
  const table = new ProblemTable()
  const [revision, setRevision] = createSignal(0)
  const pending = new Map<string, readonly Diagnostic[]>()
  let timer: ReturnType<typeof setTimeout> | null = null

  function stopTimer() {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  /** Shows what was recorded so far. */
  function flush() {
    stopTimer()
    if (!pending.size) return
    for (const [path, diagnostics] of pending) table.set('language', path, diagnostics)
    pending.clear()
    setRevision(table.revision)
  }

  function record(path: string, diagnostics: readonly Diagnostic[]) {
    pending.set(path, diagnostics)
    timer ??= setTimeout(flush, FLUSH_MS)
  }

  /** Removes the problems of the language server. */
  function clear() {
    stopTimer()
    pending.clear()
    table.clear('language')
    setRevision(table.revision)
  }

  return { table, revision, record, flush, clear }
}
