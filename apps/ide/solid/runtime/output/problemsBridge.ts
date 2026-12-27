import { $PROXY, createMemo } from '@solidjs/signals'

import type { PanelHost } from '../../../app/components/panel/panelHost'
import {
  groupProblems,
  type ProblemDiagnostic,
  type ProblemItem
} from '../../../app/utils/problems'
import type { NativeOutputCommands, ProblemsSnapshot } from '../../output/contracts'
import { outputData, type OutputScope } from './scope'

function plainDiagnostics(diagnostics: readonly ProblemDiagnostic[]): ProblemDiagnostic[] {
  const result: ProblemDiagnostic[] = new Array(diagnostics.length)
  for (let i = 0; i < diagnostics.length; i++) {
    const item = diagnostics[i]!
    result[i] =
      Reflect.get(item, $PROXY) !== undefined ||
      (item.lint && Reflect.get(item.lint, $PROXY) !== undefined)
        ? outputData(item)
        : item
  }
  return result
}

function sameProblemItem(left: ProblemItem, right: ProblemItem): boolean {
  if (
    left.provider !== right.provider ||
    left.severity !== right.severity ||
    left.message !== right.message ||
    left.summary !== right.summary ||
    left.source !== right.source ||
    left.line !== right.line ||
    left.column !== right.column ||
    left.raw !== right.raw ||
    left.context !== right.context ||
    left.logLevel !== right.logLevel ||
    left.firstTimestamp !== right.firstTimestamp ||
    left.lastTimestamp !== right.lastTimestamp ||
    left.occurrences !== right.occurrences ||
    left.stale !== right.stale
  )
    return false
  if (left.lint === right.lint) return true
  if (!left.lint || !right.lint) return false
  return (
    left.lint.rule === right.lint.rule &&
    left.lint.path === right.lint.path &&
    left.lint.message === right.lint.message &&
    left.lint.range?.start.offset === right.lint.range?.start.offset &&
    left.lint.range?.end.offset === right.lint.range?.end.offset &&
    left.lint.fixes?.length === right.lint.fixes?.length
  )
}

export function useOutputProblems(host: PanelHost, scope: OutputScope) {
  const snapshot = createMemo<ProblemsSnapshot>(() => {
    const log = host.diagnostics.contentLog
    return {
      entries: [...host.diagnostics.problems].map(([path, diagnostics]) => [
        path,
        plainDiagnostics(diagnostics)
      ]),
      contentLog: {
        rawText: log.rawText,
        paths: [...log.paths],
        path: log.path,
        selectedPath: log.selectedPath,
        error: log.error,
        truncated: log.truncated,
        following: log.following,
        native: log.native
      }
    }
  })
  const currentItem = (path: string, item: ProblemItem) => {
    const diagnostics = host.diagnostics.problems.get(path)
    if (!diagnostics) return undefined
    const single = new Map([[path, diagnostics]])
    return groupProblems(single)[0]?.items.find(candidate => sameProblemItem(candidate, item))
  }
  const commands: NativeOutputCommands['problems'] = {
    open: (ticket, path, item) =>
      scope.run(ticket, () => {
        if (!path || !host.diagnostics.problems.has(path)) return
        const current = item ? currentItem(path, item) : undefined
        if (!item || current)
          return host.openFile(path, current?.line ?? undefined, current?.column ?? undefined)
      }),
    fix: (ticket, path, item, title) =>
      scope.run(ticket, () => {
        const lint = currentItem(path, item)?.lint
        if (lint?.fixes?.some(fix => fix.title === title))
          host.diagnostics.applyLintFix(lint, title)
      }),
    selectLog: (ticket, path) =>
      scope.run(ticket, () => {
        if (
          host.diagnostics.contentLog.native &&
          (path === null || host.diagnostics.contentLog.paths.includes(path))
        )
          host.diagnostics.contentLog.select(path)
      }),
    importLog: (ticket, file) =>
      scope.run(ticket, () => host.diagnostics.contentLog.importLog(file)),
    clearLog: ticket => scope.run(ticket, () => host.diagnostics.contentLog.clear()),
    toggleFollowing: ticket =>
      scope.run(ticket, () => {
        if (host.diagnostics.contentLog.native) host.diagnostics.contentLog.toggleFollowing()
      })
  }
  return { snapshot, commands }
}
