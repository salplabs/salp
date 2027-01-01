import type { AssetKind } from '@salplabs/asset-source'
import { hasUnsavedResourceChangesNow, type WorkspaceSources } from '@salplabs/ide-core/workspace'
import type { OutsideChanges } from '@salplabs/ide-runtime/browser'
import type { PreviewAssetStore } from '~/workbench/preview/assetStore'
import type { FeatureThumbnails } from '~/workbench/preview/featureThumbnails'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { createAssetKindResolver } from '~/workbench/preview/assetKinds'

type OpenText = Pick<
  DocumentResource,
  'dirty' | 'hasUnsavedChangesNow' | 'observedDisk' | 'applyExternal' | 'snapshot'
>

type Readers = {
  isCurrent(): boolean
  sources: Pick<WorkspaceSources, 'invalidate'>
  assets: Pick<PreviewAssetStore, 'invalidateAsset'> | null
  thumbnails: Pick<FeatureThumbnails, 'invalidate'>
  /** The text of a file that is open in an editor. */
  openText(path: string): OpenText | undefined
  /** The files of all of them. */
  openTextPaths(): readonly string[]
  readText(path: string): Promise<string>
  emitAssetChange(change: { path: string; kind: AssetKind }): void
  markProjectIndexDirty(): void
}

/** The last change of each open text. An older read that ends later says nothing. */
const lastChange = new WeakMap<OpenText, object>()

/**
 * Shows what a file holds now. Unsaved edits stay, and saving them finds the conflict. If the file
 * holds the same text, they are saved. A file that is gone keeps its text on screen.
 */
async function reloadText(
  text: OpenText,
  read: () => Promise<string>,
  isCurrent: () => boolean
): Promise<void> {
  const known = text.observedDisk()
  const source = await read().catch(() => known)
  if (!isCurrent()) return
  const isUnsaved = hasUnsavedResourceChangesNow(text)
  if (isUnsaved && source !== text.snapshot().source) return
  // The editor saved or loaded the file meanwhile, maybe after this read.
  if (text.observedDisk() !== known) return reloadText(text, read, isCurrent)
  if (source !== null && (isUnsaved || source !== known))
    await text.applyExternal(source, () => isCurrent() && text.observedDisk() === known)
}

/** Let everything that shows project files read those again that other programs changed. */
export function publishOutsideChanges({ paths, everything }: OutsideChanges, readers: Readers) {
  readers.markProjectIndexDirty()
  const kindOf = createAssetKindResolver()
  const emit = (path: string) => readers.emitAssetChange({ path, kind: kindOf(path) })
  // Previews read the text of an open file from its editor, so that goes first.
  const reload = (path: string, text: OpenText) => {
    const change = {}
    lastChange.set(text, change)
    const isCurrent = () =>
      lastChange.get(text) === change && readers.isCurrent() && readers.openText(path) === text
    void reloadText(text, () => readers.readText(path), isCurrent)
      .catch(() => undefined)
      .then(() => {
        if (isCurrent()) emit(path)
      })
  }
  if (everything) {
    readers.sources.invalidate('')
    readers.assets?.invalidateAsset()
    readers.thumbnails.invalidate()
    for (const path of readers.openTextPaths()) {
      const text = readers.openText(path)
      if (text) reload(path, text)
    }
    return
  }
  for (const path of paths) readers.sources.invalidate(path)
  for (const path of paths) {
    const text = readers.openText(path)
    if (text) reload(path, text)
    else emit(path)
  }
}
