import type { CompletionSource } from '@codemirror/autocomplete'
import type { Extension } from '@codemirror/state'
import { salpExtraCompletions } from '@salpland/codemirror-lsp'

/** A `variable.*` name an embedded Molang expression can reference. */
export type ExpressionVariable = {
  /** Name without the `variable.`/`v.` prefix. */
  name: string
  detail: string
}

/** Complete members after `variable.` or `v.` from the provided names. */
export function expressionVariableCompletionSource(
  variables: () => readonly ExpressionVariable[]
): CompletionSource {
  return context => {
    const match = context.matchBefore(/\b(?:variable|v)\.[a-z0-9_]*$/i)
    if (!match) return null
    const from = match.from + match.text.indexOf('.') + 1
    const options = variables().map(variable => ({
      label: variable.name,
      detail: variable.detail,
      type: 'variable'
    }))
    return options.length ? { from, options, validFor: /^[a-z0-9_]*$/i } : null
  }
}

export function expressionVariableCompletions(
  variables: () => readonly ExpressionVariable[]
): Extension {
  return salpExtraCompletions.of(expressionVariableCompletionSource(variables))
}
