import { createMissingAssets, type MissingAsset } from '~/workbench/preview/missingAssets'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'

/** What the preview could not find, and whether it has to look again. */
export function createPreviewLookups(context: () => ModelPreviewContext | null) {
  const missing = createMissingAssets()
  /** Whether something was looked up before the index knew the project, so its absence means nothing. */
  let lookedUpEarly = false
  function reportMissing(part: string, assets: readonly MissingAsset[]) {
    if (assets.length && awaitsIndex()) lookedUpEarly = true
    else missing.report(part, assets)
  }
  /** Whether the project or its index is still on its way, so finding nothing is no answer yet. */
  function awaitsIndex() {
    const current = context()
    return !current || (current.indexReady?.() === false && !current.indexError?.())
  }
  return {
    missingAssets: missing.list,
    awaitsIndex,
    reportMissing,
    forgetMissing() {
      missing.clear()
      lookedUpEarly = false
    },
    /** Whether something was missing that may be there now. */
    shouldLookAgain() {
      const should = lookedUpEarly || missing.list().length > 0
      lookedUpEarly = false
      return should
    }
  }
}
export type PreviewLookups = ReturnType<typeof createPreviewLookups>
