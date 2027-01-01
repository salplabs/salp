import { createSignal } from '@solidjs/signals'
import { heldWhileHidden } from '@salplabs/ui/view-shown'

const [releaseRevision, setReleaseRevision] = createSignal(0)

/**
 * Changes whenever the release `previewRelease` answers with does: a
 * edition or version switch, an install, a removal or a fallback. Answers
 * layered over the old release are stale; previews read this reactively
 * (preview contexts fold it into their `revision`) to reload them.
 */
export const previewReleaseRevision = heldWhileHidden(releaseRevision)

/** The vanilla packs owner reports that the release in use changed. */
export function previewReleaseChanged(): void {
  setReleaseRevision(revision => revision + 1)
}
