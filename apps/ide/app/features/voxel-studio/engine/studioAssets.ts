import { createSignal, createEffect, untrack, type Accessor } from '@solidjs/signals'
import type { WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import { createMissingAssets } from '~/workbench/preview/missingAssets'
import { createBlockTextureStore, type BlockTextureContext } from './blockTextures'
import { createBlockIconCache, type BlockIconCache } from './blockIcons'

export type StudioAssets = {
  textureContext: () => BlockTextureContext | null
  library: Accessor<WorldBlockLibrary | null>
  /**
   * Whether the block library has settled (loaded or failed). Regions wait
   * for it, so they draw once with their final materials rather than with
   * placeholders first. Defaults to always settled.
   */
  librarySettled?: Accessor<boolean>
  /** Bumps when block images or definitions change, reloading textures. */
  assetRevision?: Accessor<number>
}

export function createStudioAssets(options: StudioAssets, refreshMaterials: () => void) {
  /** What the drawn blocks lack, until the pack files change. */
  const missing = createMissingAssets()
  const textures = createBlockTextureStore({
    context: options.textureContext,
    // Icons and textures are drawn again when the library changes, so they take it as it is now.
    library: () => untrack(options.library)
  })
  const icons: BlockIconCache = createBlockIconCache(textures)
  const [iconRevision, setIconRevision] = createSignal(0)

  createEffect(
    () => [options.library(), options.assetRevision?.()],
    () => {
      textures.clear()
      missing.clear()
      refreshMaterials()
    },
    { defer: true }
  )

  // A row that got a fallback icon before the catalog settled needs to retry.
  createEffect(
    () => [options.library(), options.librarySettled?.(), options.assetRevision?.()],
    () => {
      icons.clear()
      setIconRevision(value => value + 1)
    }
  )

  function disposeAssets() {
    icons.clear()
    textures.dispose()
  }
  return { textures, icons, missing, iconRevision, disposeAssets }
}
