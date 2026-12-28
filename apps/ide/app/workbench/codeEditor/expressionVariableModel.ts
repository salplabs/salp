import type * as lsp from 'vscode-languageserver-protocol'
import type { Text } from '@salpland/code-editor'
import type { EditorFeature } from './types'

/** A `variable.*` name an embedded Molang expression can reference. */
export type ExpressionVariable = {
  /** Name without the `variable.`/`v.` prefix. */
  name: string
  detail: string
}

const MEMBER = /\b(?:variable|v)\.[a-z0-9_]*$/i
const LONGEST_NAME = 128
/** `CompletionItemKind.Variable` */
const VARIABLE = 6

/** The names that can follow `variable.` or `v.` in front of a position. */
export function variablesAt(
  text: Text,
  position: number,
  variables: readonly ExpressionVariable[]
): lsp.CompletionList | null {
  if (!variables.length) return null
  const before = text.slice(Math.max(0, position - LONGEST_NAME), position)
  if (!MEMBER.test(before)) return null
  return {
    isIncomplete: false,
    items: variables.map(({ name, detail }) => ({ label: name, detail, kind: VARIABLE }))
  }
}

export const expressionVariables =
  (variables: () => readonly ExpressionVariable[]): EditorFeature =>
  ({ model, completions }) => {
    const complete = (position: number) => variablesAt(model.text, position, variables())
    completions.add(complete)
    return () => completions.delete(complete)
  }
