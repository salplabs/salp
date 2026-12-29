import type { JsonEdit } from '@salpland/json-source/tape'
import type { FormDynamicProperties } from './formSchema'

/**
 * Problems shown on rows come from the language server's schema diagnostics;
 * the form does not re-validate values against the schema itself.
 */

export type FormIssueSeverity = 'error' | 'warning' | 'info'

/** A quick fix from the language server. */
export type FormFix = { title: string; edit: JsonEdit }

export type FormIssue = {
  message: string
  severity: FormIssueSeverity
  /** Longer guidance, when the server has some. */
  help?: string
  fixes?: FormFix[]
}

/** The subset of an LSP diagnostic the form reads. */
export type FormLspDiagnostic = {
  message: string | { value: string }
  severity?: number
  data?: unknown
  range?: { readonly start: { readonly line: number; readonly character: number } }
}

function lspFixes(data: Record<string, unknown>): FormFix[] {
  if (!Array.isArray(data.fixes)) return []
  return data.fixes.flatMap((fix: unknown) => {
    if (!fix || typeof fix !== 'object') return []
    const entry = fix as Record<string, unknown>
    if (typeof entry.title !== 'string' || typeof entry.pointer !== 'string') return []
    const { title, pointer } = entry
    const edit: JsonEdit =
      typeof entry.rename === 'string'
        ? { kind: 'rename', pointer, key: entry.rename }
        : 'value' in entry
          ? { kind: 'set', pointer, value: entry.value }
          : { kind: 'remove', pointer }
    return [{ title, edit }]
  })
}

/**
 * Group published LSP diagnostics by the JSON Pointer the server attached
 * (`data.pointer`). Diagnostics without one belong to the document (`''`);
 * transformer findings (`data.transformer`) are returned separately because
 * they describe the top-level comment, not a value. `placeOf` can find a better
 * pointer from where the problem is in the text.
 */
export function formIssuesFromLsp(
  diagnostics: Iterable<FormLspDiagnostic>,
  placeOf?: (pointer: string, line: number, character: number) => string
): {
  issues: Map<string, FormIssue[]>
  transformers: Array<FormIssue & { transformer: string }>
} {
  const issues = new Map<string, FormIssue[]>()
  const transformers: Array<FormIssue & { transformer: string }> = []
  for (const diagnostic of diagnostics) {
    const data =
      diagnostic.data && typeof diagnostic.data === 'object'
        ? (diagnostic.data as Record<string, unknown>)
        : {}
    const severity: FormIssueSeverity =
      diagnostic.severity === 2
        ? 'warning'
        : diagnostic.severity && diagnostic.severity > 2
          ? 'info'
          : 'error'
    const issue: FormIssue = {
      message:
        typeof diagnostic.message === 'string' ? diagnostic.message : diagnostic.message.value,
      severity,
      ...(typeof data.help === 'string' && data.help ? { help: data.help } : {}),
      fixes: lspFixes(data)
    }
    if (typeof data.transformer === 'string') {
      transformers.push({ ...issue, transformer: data.transformer })
      continue
    }
    let pointer = typeof data.pointer === 'string' ? data.pointer : ''
    const { range } = diagnostic
    if (placeOf && range) pointer = placeOf(pointer, range.start.line, range.start.character)
    const existing = issues.get(pointer)
    if (existing) existing.push(issue)
    else issues.set(pointer, [issue])
  }
  return { issues, transformers }
}

const MAX_PATTERN_CACHE = 512
const patternCache = new Map<string, RegExp | null>()

function compilePattern(pattern: string): RegExp | null {
  if (patternCache.has(pattern)) return patternCache.get(pattern)!
  let compiled: RegExp | null
  try {
    compiled = new RegExp(pattern, 'u')
  } catch {
    // Schema regex dialects (e.g. ECMA-262 vs. PCRE) differ; skip what JS cannot compile.
    compiled = null
  }
  if (patternCache.size >= MAX_PATTERN_CACHE) patternCache.clear()
  patternCache.set(pattern, compiled)
  return compiled
}

/** Whether `key` is accepted as a new dynamic object key. Returns an error message or null. */
export function validateDynamicKey(
  key: string,
  dynamic: Pick<
    FormDynamicProperties,
    'keyPatterns' | 'keyPatternRequired' | 'namePatterns'
  > | null,
  existing: Iterable<string>
): string | null {
  const name = key.trim()
  if (!name) return 'Enter a name.'
  for (const entry of existing) if (entry === name) return 'An entry with that name already exists.'
  if (!dynamic) return null
  const matches = (pattern: string) => compilePattern(pattern)?.test(name) ?? true
  const broken = dynamic.namePatterns.find(entry => !matches(entry.pattern))
  if (broken)
    return broken.message
      ? `\`${name}\` is not a valid name. ${broken.message}`
      : `The name must match ${broken.pattern}.`
  if (
    dynamic.keyPatternRequired &&
    dynamic.keyPatterns.length &&
    !dynamic.keyPatterns.some(matches)
  )
    return `The name must match ${dynamic.keyPatterns.join(' or ')}.`
  return null
}

/** Group externally reported problems (e.g. schema diagnostics) by pointer. */
export function formIssuesByPointer(
  diagnostics: Iterable<{ pointer: string; message: string; severity?: FormIssueSeverity }>,
  basePointer = ''
): Map<string, FormIssue[]> {
  const issues = new Map<string, FormIssue[]>()
  for (const diagnostic of diagnostics) {
    const pointer = `${basePointer}${diagnostic.pointer}`
    const entry = { message: diagnostic.message, severity: diagnostic.severity ?? 'error' }
    const existing = issues.get(pointer)
    if (existing) existing.push(entry)
    else issues.set(pointer, [entry])
  }
  return issues
}
