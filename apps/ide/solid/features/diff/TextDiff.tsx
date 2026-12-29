import { createEffect, createMemo, createSignal, Errored, Loading, untrack } from 'solid-js'
import { Alert, LoadingState } from '@salpland/ui'
import type { DiffView } from '@salpland/pegea/extensions/diff'

export interface TextDiffProps {
  readonly path: string
  readonly original: string
  readonly modified: string
  /** Lets the user comment on lines of the modified text. Lines count from 1. */
  onComment?(line: number, text: string): void
}

const loadDiff = () => import('../../../app/workbench/codeEditor/textDiff')
const normalized = (text: string) => (text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text)

/** Shared native readonly comparison used by Git and Agent change reviews. */
export function TextDiff(props: TextDiffProps) {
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

function Comparison(props: TextDiffProps) {
  const diff = createMemo(loadDiff)
  const original = createMemo(() => normalized(props.original))
  const modified = createMemo(() => normalized(props.modified))
  const [target, setTarget] = createSignal<HTMLDivElement | undefined>(undefined, {
    ownedWrite: true
  })
  let view: DiffView | undefined
  createEffect(
    () => ({ target: target(), path: props.path, diff: diff() }),
    ({ target, path, diff }) => {
      if (!target) return
      const created = (view = untrack(() =>
        diff.createTextDiff(
          target,
          path,
          original(),
          modified(),
          // Read per comment, so a new handler needs no new view.
          props.onComment && ((line, text) => props.onComment?.(line, text))
        )
      ))
      return () => {
        if (view === created) view = undefined
        created.dispose()
      }
    }
  )
  createEffect(
    () => [original(), modified()] as const,
    ([original, modified]) => view?.update(original, modified)
  )
  return (
    <div
      ref={setTarget}
      aria-label="Text comparison"
      class="min-h-0 flex-1 overflow-hidden outline-none"
    />
  )
}
