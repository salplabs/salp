import { createMemo, createSignal, onCleanup, refresh, untrack } from 'solid-js'
import { requestJsonTransformers } from '@salpland/ide-runtime/browser'
import type { JsonTransformers, LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import {
  applyStructuredTransformerEdit,
  applyTransformerEdit,
  type TransformerEdit
} from '@salpland/editor-json-form'
import { abortableDelay } from './useJsonSchemas'
/** Transformer metadata participates in the same Solid async graph as source. */
export function useJsonTransformers(
  input: () => {
    connection?: LanguageServerConnection | null
    uri?: string | null
    source: string
  }
) {
  // Accepted edits retain their source offsets until native publication. This
  // command metadata allows sequential edits without reading an older frame.
  let accepted:
    | { source: string; value: JsonTransformers; connection: LanguageServerConnection; uri: string }
    | undefined
  let previousSource: string | undefined
  const sourceText = createMemo(() => input().source)
  const [state, setState] = createSignal(
    () => {
      const { connection, uri } = input()
      const text = sourceText()
      const delay = previousSource !== undefined && previousSource !== text ? 120 : 0
      previousSource = text
      if (!connection || !uri) return null
      if (accepted?.connection === connection && accepted.uri === uri && accepted.source === text)
        return accepted
      const abort = new AbortController()
      onCleanup(() => abort.abort())
      return (async () => {
        if (delay) await abortableDelay(delay, abort.signal)
        try {
          const value = await requestJsonTransformers(connection, uri, abort.signal)
          return { source: text, value }
        } catch (error) {
          if (abort.signal.aborted) throw error
          return null
        }
      })()
    },
    { loadingValue: null, ownedWrite: true }
  )
  return {
    value: () => state()?.value ?? null,
    refresh: () => refresh(state),
    apply(edit: TransformerEdit, source?: string) {
      return untrack(() => {
        const question = input(),
          text = source ?? question.source
        const current =
          accepted &&
          accepted.connection === question.connection &&
          accepted.uri === question.uri &&
          accepted.source === text
            ? accepted
            : state()
        if (!current || current.source !== text) {
          refresh(state)
          return null
        }
        if (edit.kind === 'comment') return applyTransformerEdit(text, current.value.comment, edit)
        const next = applyStructuredTransformerEdit(text, current.value.comment, edit)
        if (!next) {
          refresh(state)
          return null
        }
        if (!question.connection || !question.uri) return null
        accepted = {
          source: next.source,
          value: { ...current.value, comment: next.comment },
          connection: question.connection,
          uri: question.uri
        }
        setState(accepted)
        return next.source
      })
    }
  }
}
