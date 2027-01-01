import type {
  LintDiagnostic,
  LintFix,
  LintReport,
  LintSeverity,
  SourceReplacement
} from '@salplabs/ide-runtime/protocol'
import { lineStartsOf } from './lineStarts'
import type { ProblemDiagnostic } from '~/workbench/problems/problems'

const SEVERITY: Record<LintSeverity, 1 | 2 | 3 | 4> = { error: 1, warning: 2, info: 3, hint: 4 }

/** Lint findings for the Problems panel, keyed by project-relative path ('' = project). */
export function lintProblems(report: LintReport | null): Map<string, ProblemDiagnostic[]> {
  const result = new Map<string, ProblemDiagnostic[]>()
  for (const diagnostic of report?.diagnostics ?? []) {
    const path = diagnostic.path ?? ''
    const problem: ProblemDiagnostic = {
      provider: 'lint',
      source: 'Check',
      code: diagnostic.rule,
      message: diagnostic.help ? `${diagnostic.message}\n${diagnostic.help}` : diagnostic.message,
      summary: diagnostic.message,
      severity: SEVERITY[diagnostic.severity],
      lint: diagnostic,
      ...(diagnostic.range
        ? {
            range: {
              start: {
                line: diagnostic.range.start.line,
                character: diagnostic.range.start.character
              },
              end: { line: diagnostic.range.end.line, character: diagnostic.range.end.character }
            }
          }
        : {})
    }
    const bucket = result.get(path)
    if (bucket) bucket.push(problem)
    else result.set(path, [problem])
  }
  return result
}

/** The finding in `diagnostics` that corresponds to `target` from an earlier run. */
export function matchingDiagnostic(
  diagnostics: readonly LintDiagnostic[],
  target: LintDiagnostic
): LintDiagnostic | undefined {
  const candidates = diagnostics.filter(
    item =>
      item.rule === target.rule && item.path === target.path && item.message === target.message
  )
  // Edits may have moved it: prefer the occurrence nearest its old line.
  const line = target.range?.start.line ?? 0
  const distance = (item: LintDiagnostic) => Math.abs((item.range?.start.line ?? 0) - line)
  return candidates.reduce<LintDiagnostic | undefined>(
    (best, item) => (!best || distance(item) < distance(best) ? item : best),
    undefined
  )
}

/** JS string index of an LSP-style position (UTF-16 columns). */
function indexFromLineStarts(
  lineStarts: readonly number[],
  sourceLength: number,
  position: { line: number; character: number }
): number {
  const line = Math.max(0, position.line)
  if (line >= lineStarts.length) return sourceLength
  const lineEnd = line + 1 < lineStarts.length ? lineStarts[line + 1]! - 1 : sourceLength
  return Math.min(lineStarts[line]! + position.character, lineEnd)
}

type FileSpans = { starts: number[]; ends: number[] }

function lowerBound(values: readonly number[], target: number): number {
  let low = 0
  let high = values.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (values[mid]! < target) low = mid + 1
    else high = mid
  }
  return low
}

function hasSpanConflict(spans: FileSpans, start: number, end: number): boolean {
  const index = lowerBound(spans.starts, start)
  if (index > 0) {
    const from = spans.starts[index - 1]!
    const to = spans.ends[index - 1]!
    if ((start < to && from < end) || start === from) return true
  }
  if (index < spans.starts.length) {
    const from = spans.starts[index]!
    const to = spans.ends[index]!
    if ((start < to && from < end) || start === from) return true
  }
  return false
}

/** Insert a span, merging overlapping or same-start spans so neighbours decide conflicts. */
function insertSpan(spans: FileSpans, start: number, end: number): void {
  const { starts, ends } = spans
  let index = lowerBound(starts, start)
  let mergedStart = start
  let mergedEnd = end
  if (index > 0 && start < ends[index - 1]!) {
    index -= 1
    mergedStart = starts[index]!
    mergedEnd = Math.max(ends[index]!, mergedEnd)
  }
  let removeCount = 0
  while (
    index + removeCount < starts.length &&
    (starts[index + removeCount]! === mergedStart || starts[index + removeCount]! < mergedEnd)
  ) {
    mergedEnd = Math.max(mergedEnd, ends[index + removeCount]!)
    removeCount += 1
  }
  if (removeCount === 1) {
    starts[index] = mergedStart
    ends[index] = mergedEnd
  } else {
    starts.splice(index, removeCount, mergedStart)
    ends.splice(index, removeCount, mergedEnd)
  }
}

/** The first safe fix of each diagnostic, without overlapping edits. */
export function safeFixes(diagnostics: readonly LintDiagnostic[]): LintFix[] {
  const taken = new Map<string, FileSpans>()
  const fixes: LintFix[] = []
  for (const diagnostic of diagnostics) {
    const fix = diagnostic.fixes?.find(candidate => candidate.safe)
    if (!fix?.edits.length) continue
    let conflicts = false
    for (let index = 0; index < fix.edits.length; index++) {
      const edit = fix.edits[index]!
      const existing = taken.get(edit.path)
      if (existing && hasSpanConflict(existing, edit.range.start.offset, edit.range.end.offset)) {
        conflicts = true
        break
      }
    }
    if (conflicts) continue
    for (let index = 0; index < fix.edits.length; index++) {
      const edit = fix.edits[index]!
      let existing = taken.get(edit.path)
      if (!existing) {
        existing = { starts: [], ends: [] }
        taken.set(edit.path, existing)
      }
      insertSpan(existing, edit.range.start.offset, edit.range.end.offset)
    }
    fixes.push(fix)
  }
  return fixes
}

/** Apply `fixes` to the sources they touch in a single forward pass. */
export function planFixes(
  fixes: readonly LintFix[],
  documents: ReadonlyArray<{ path: string; source: string }>
): SourceReplacement[] {
  const byPath = new Map<string, Array<LintFix['edits'][number]>>()
  for (const fix of fixes) {
    for (const edit of fix.edits) {
      let bucket = byPath.get(edit.path)
      if (!bucket) {
        bucket = []
        byPath.set(edit.path, bucket)
      }
      bucket.push(edit)
    }
  }
  const plan: SourceReplacement[] = []
  for (const { path, source } of documents) {
    const edits = byPath.get(path)
    if (!edits?.length) continue
    const lineStarts = lineStartsOf(source)
    const ordered = new Array<{ start: number; end: number; text: string }>(edits.length)
    for (let index = 0; index < edits.length; index++) {
      const edit = edits[index]!
      ordered[index] = {
        start: indexFromLineStarts(lineStarts, source.length, edit.range.start),
        end: indexFromLineStarts(lineStarts, source.length, edit.range.end),
        text: edit.newText
      }
    }
    ordered.sort((left, right) => left.start - right.start || left.end - right.end)
    let overlapping = false
    let cursor = 0
    for (let index = 0; index < ordered.length; index++) {
      const edit = ordered[index]!
      if (edit.start < cursor || edit.end < edit.start) {
        overlapping = true
        break
      }
      cursor = edit.end
    }
    let after: string
    if (overlapping) {
      after = source
      ordered.sort((left, right) => right.start - left.start || right.end - left.end)
      for (let index = 0; index < ordered.length; index++) {
        const edit = ordered[index]!
        after = after.slice(0, edit.start) + edit.text + after.slice(edit.end)
      }
    } else {
      const chunks: string[] = []
      cursor = 0
      for (let index = 0; index < ordered.length; index++) {
        const edit = ordered[index]!
        if (edit.start > cursor) chunks.push(source.slice(cursor, edit.start))
        if (edit.text) chunks.push(edit.text)
        cursor = edit.end
      }
      if (cursor < source.length) chunks.push(source.slice(cursor))
      after = chunks.join('')
    }
    if (after !== source) plan.push({ path, before: source, after, replacements: ordered.length })
  }
  return plan
}
