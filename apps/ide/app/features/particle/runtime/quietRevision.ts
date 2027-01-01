import { createEffect, createMemo, createSignal, untrack, type Accessor } from '@solidjs/signals'
import type { ParticlePreviewContext } from '~/workbench/preview/previewContext'

/** How long the project has to stay the same, in milliseconds. */
const QUIET = 120

/**
 * The project's revision once edits pause. Every change to a file counts as one,
 * so a drag makes a new revision per frame, and each asks the index and the
 * files of the project again.
 */
export function createQuietRevision(
  context: Accessor<Pick<ParticlePreviewContext, 'revision'> | null | undefined>
): Accessor<number | undefined> {
  const latest = createMemo(() => context()?.revision?.())
  const [quiet, setQuiet] = createSignal(untrack(latest))
  createEffect(latest, revision => {
    const timer = setTimeout(() => setQuiet(revision), QUIET)
    return () => clearTimeout(timer)
  })
  return quiet
}
