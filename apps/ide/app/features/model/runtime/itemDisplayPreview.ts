import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import {
  compileBedrockGeometry,
  resolveItemDisplay,
  type BedrockGeometry,
  type ItemDisplay,
  type ItemDisplayContext,
  type Mat4
} from '@salpland/model-viewer/core'
import type { GeometryEntry } from '@salpland/editor-model'
import type { ModelViewerCameraView } from '@salpland/model-viewer'

/** `item_display_transforms` contexts in the order the menu lists them. */
export const ITEM_DISPLAY_LABELS: Readonly<Record<ItemDisplayContext, string>> = {
  gui: 'Inventory',
  ground: 'Dropped',
  fixed: 'Item frame',
  firstperson_righthand: 'First person, right hand',
  firstperson_lefthand: 'First person, left hand',
  thirdperson_righthand: 'Third person, right hand',
  thirdperson_lefthand: 'Third person, left hand',
  head: 'Head',
  shelf: 'Shelf',
  embedded: 'Embedded'
}

export type ItemDisplayViewer = {
  setItemDisplay?: (
    display: { key: string; matrix: Mat4; view: ModelViewerCameraView } | null
  ) => void
}

/** Slots and item frames are seen head-on; everything else from an angle. */
function viewOf(context: ItemDisplayContext): ModelViewerCameraView {
  if (context === 'gui') return 'back'
  return context === 'fixed' ? 'front' : 'perspective'
}

/**
 * Shows the model as the item it becomes (in a slot, a hand, a frame). Only
 * the viewport moves: neither the geometry nor its undo history changes.
 */
export function createItemDisplayPreview(options: {
  viewer: () => ItemDisplayViewer | null
  geometry: () => GeometryEntry | null
  formatVersion: () => string | null
  isBlock: () => boolean
}) {
  const [context, setContext] = createSignal<ItemDisplayContext | null>(null)
  const transforms = () =>
    (options.geometry() as { item_display_transforms?: unknown } | null)?.item_display_transforms
  /** Blocks become items; other geometry only when it says how. */
  const available = createMemo(
    () => !!options.geometry() && (options.isBlock() || transforms() !== undefined)
  )
  const display = createMemo((): ItemDisplay | null => {
    const shown = context()
    const geometry = options.geometry()
    if (!shown || !geometry || !available()) return null
    return resolveItemDisplay({
      context: shown,
      formatVersion: options.formatVersion(),
      transforms: transforms(),
      bounds: shown === 'gui' ? compileBedrockGeometry(geometry as BedrockGeometry).bounds : null
    })
  })
  createEffect(
    () => [options.viewer(), context(), display()] as const,
    ([viewer, shown, current]) =>
      untrack(() =>
        viewer?.setItemDisplay?.(
          shown && current?.status === 'ready'
            ? { key: shown, matrix: current.matrix, view: viewOf(shown) }
            : null
        )
      )
  )
  return {
    itemDisplayAvailable: available,
    /** The context asked for; null shows the model as authored. */
    itemDisplayContext: () => (available() ? context() : null),
    itemDisplay: display,
    showItemDisplay: (next: ItemDisplayContext | null) => {
      setContext(next)
    }
  }
}
