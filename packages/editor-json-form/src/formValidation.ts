import type { JsonEdit } from '@salplabs/json-source/tape'
import type { FormDynamicProperties } from './formSchema'

/**
 * Problems shown on rows come from the language server's schema diagnostics;
 * the form does not re-validate values against the schema itself.
 */

export type FormIssueSeverity = 'error' | 'warning' | 'info'

/** A quick fix from the language server. */
export type FormFix = { title: string; edit: JsonEdit }

/** With the rule that it breaks, and where that is explained. */
export type FormIssue = Pick<FormLspDiagnostic, 'source' | 'code' | 'codeDescription'> & {
  message: string
  severity: FormIssueSeverity
  /** Longer guidance, when the server has some. */
  help?: string
  fixes?: FormFix[]
}

/** A problem of the comment at the top of a file, which says what a build does with the file. */
export type TransformerIssue = FormIssue & {
  /** The name of the statement, unless the comment can't be read. */
  transformer: string | null
  /** The check that found it, such as `std/transformer/missing-file`. */
  rule: string
  /** The text that it is about: a statement, or one of its values. */
  about: string
}

type FormLspPosition = { readonly line: number; readonly character: number }
type FormLspRange = { readonly start: FormLspPosition; readonly end: FormLspPosition }

/** The subset of an LSP diagnostic the form reads. */
export type FormLspDiagnostic = {
  message: string | { value: string }
  severity?: number
  source?: string
  code?: number | string
  codeDescription?: { readonly href: string }
  data?: unknown
  range?: FormLspRange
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

const TRANSFORMER_RULES = 'std/transformer/'

/**
 * Group published LSP diagnostics by the JSON Pointer the server attached
 * (`data.pointer`). Diagnostics without one belong to the document (`''`);
 * findings of transformers are returned separately because they describe the
 * top-level comment, not a value. `placeOf` can find a better pointer from where
 * the problem is in the text, and `textOf` reads that text.
 */
export function formIssuesFromLsp(
  diagnostics: Iterable<FormLspDiagnostic>,
  placeOf?: (pointer: string, line: number, character: number) => string,
  textOf?: (range: FormLspRange) => string
): {
  issues: Map<string, FormIssue[]>
  transformers: TransformerIssue[]
} {
  const issues = new Map<string, FormIssue[]>()
  const transformers: TransformerIssue[] = []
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
      fixes: lspFixes(data),
      source: diagnostic.source,
      code: diagnostic.code,
      codeDescription: diagnostic.codeDescription
    }
    const { range } = diagnostic
    const rule = typeof data.rule === 'string' ? data.rule : ''
    // A missing file or a comment that can't be read comes without the name of a transformer.
    const transformer = typeof data.transformer === 'string' ? data.transformer : null
    if (transformer !== null || rule.startsWith(TRANSFORMER_RULES)) {
      const about = (range && textOf?.(range)) ?? ''
      transformers.push({ ...issue, transformer, rule, about })
      continue
    }
    let pointer = typeof data.pointer === 'string' ? data.pointer : ''
    if (placeOf && range) pointer = placeOf(pointer, range.start.line, range.start.character)
    const existing = issues.get(pointer)
    if (existing) existing.push(issue)
    else issues.set(pointer, [issue])
  }
  return { issues, transformers }
}

function compilePattern(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, 'u')
  } catch {
    // The schema may use a regex dialect that JavaScript cannot compile.
    return null
  }
}

/** Whether `key` is accepted as a new dynamic object key. Returns an error message or null. */
export function validateDynamicKey(
  key: string,
  dynamic: Pick<
    FormDynamicProperties,
    'keyPatterns' | 'keyPatternRequired' | 'namePatterns'
  > | null,
  existing: Iterable<string> | ((name: string) => boolean)
): string | null {
  const name = key.trim()
  if (!name) return 'Enter a name.'
  const duplicate = 'An entry with that name already exists.'
  if (typeof existing === 'function') {
    if (existing(name)) return duplicate
  } else for (const entry of existing) if (entry === name) return duplicate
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
