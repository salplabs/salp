import { createEffect, createMemo, createSignal, Errored, Loading, untrack } from 'solid-js'
import { Alert, LoadingState } from '@salpland/ui'
import type { EditorView } from '@codemirror/view'
import type { TextDiffInput } from '../../../app/workbench/editor/textDiffView'

/** Shared native readonly comparison used by Git and Agent change reviews. */
export function TextDiff(props: TextDiffInput) {
  return (
    <Errored
      fallback={reason => (
        <Alert title="Text comparison unavailable" description={String(reason())} tone="danger" />
      )}
    >
      <Loading fallback={<LoadingState label="Preparing text comparison" variant="fill" />}>
        <Comparison {...props} />
      </Loading>
    </Errored>
  )
}
function Comparison(props: TextDiffInput) {
  const renderer = createMemo(() => import('../../../app/workbench/editor/textDiffView'))
  const [target, setTarget] = createSignal<HTMLDivElement | undefined>(undefined, {
    ownedWrite: true
  })
  const [binding, setBinding] = createSignal<{
    view: EditorView
    update: typeof import('../../../app/workbench/editor/textDiffView').updateTextDiffView
  } | null>(null)
  createEffect(
    () => ({ target: target(), path: props.path, renderer: renderer() }),
    input => {
      if (!input.target) return
      const current = {
        view: input.renderer.createTextDiffView(
          input.target,
          untrack(() => ({
            path: props.path,
            original: props.original,
            modified: props.modified,
            // Read per comment, so a caller's new handler needs no new view.
            ...(props.onComment
              ? { onComment: (line: number, text: string) => props.onComment?.(line, text) }
              : {})
          }))
        ),
        update: input.renderer.updateTextDiffView
      }
      setBinding(current)
      return () => {
        setBinding(null)
        current.view.destroy()
      }
    }
  )
  createEffect(
    () => ({
      current: binding(),
      path: props.path,
      original: props.original,
      modified: props.modified
    }),
    ({ current, ...input }) => {
      current?.update(current.view, input)
    }
  )
  return (
    <div
      ref={setTarget}
      aria-label="Text comparison"
      class="min-h-0 flex-1 overflow-auto outline-none [&_.cm-editor]:h-full [&_.cm-editor]:min-h-0 [&_.cm-scroller]:overflow-auto [&_.cm-scroller]:font-mono [&_.cm-scroller]:text-xs"
    />
  )
}
