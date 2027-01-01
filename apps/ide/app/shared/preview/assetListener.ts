import { collectWhileHidden } from '@salplabs/ui/view-shown'
import type { AssetChangeListener } from '@salplabs/asset-source'

/**
 * A listener for changed assets in a view. Create it while the view is built, and use it for every
 * subscription. While the view is hidden, it waits with the last change of each file.
 */
export function viewAssetListener(listener: AssetChangeListener): AssetChangeListener {
  return collectWhileHidden(listener, change => `${change.kind}\0${change.path}`)
}
