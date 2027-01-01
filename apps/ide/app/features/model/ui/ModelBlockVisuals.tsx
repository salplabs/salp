import { createMemo, Show } from 'solid-js'
import { OutlineNav, type OutlineNavGroup } from '@salplabs/ui'
import { blockVisuals, moveBlockPermutation, type BlockVisual } from '@salplabs/editor-model'
import { blockVisualLabel } from './ModelBlockLook'
import type { ModelPreviewController } from './useModelRuntime'

/** The looks of a block in the order they apply. Permutations can be moved. */
export function ModelBlockVisuals(props: {
  preview: ModelPreviewController
  value: string | null
  onValueChange: (id: string) => void
  tell: (message: string | null) => void
}) {
  const exposed = () => props.preview.exposed
  // Placed (its own, then permutations, a later one winning), item, embedded.
  const visuals = createMemo(() => {
    const document = exposed().blockDocument()
    return document ? blockVisuals(document) : []
  })
  const visualItem = (visual: BlockVisual) => ({
    id: `bv:${visual.id}`,
    label: blockVisualLabel(visual),
    icon: visual.kind === 'item' ? 'package' : visual.kind === 'embedded' ? 'flower' : 'box',
    iconTone: 'muted' as const,
    description: !visual.declared
      ? 'Same as placed'
      : visual.permutation === null
        ? undefined
        : `Permutation ${visual.permutation + 1}`
  })
  const placedVisuals = () => visuals().filter(visual => visual.kind === 'placed')
  const visualOrder = createMemo<OutlineNavGroup[]>(() => [
    { id: 'block-visuals', items: placedVisuals().map(visualItem) }
  ])
  const otherVisuals = createMemo<OutlineNavGroup[]>(() => [
    {
      id: 'block-other-visuals',
      items: visuals()
        .filter(visual => visual.kind !== 'placed' && visual.permutation === null)
        .map(visualItem)
    }
  ])
  /** Moving a permutation's look moves the permutation; the block's own stays first. */
  const reorderVisuals = (moved: { from: number; to: number }) => {
    const from = placedVisuals()[moved.from]?.permutation
    const to = placedVisuals()[moved.to]?.permutation
    if (from === null || from === undefined || to === null || to === undefined) {
      props.tell("The block's own look stays first.")
      return false
    }
    void exposed()
      .editBlock(text => moveBlockPermutation(text, from, to))
      .then(props.tell)
  }

  return (
    <Show when={visuals().length}>
      <section aria-label="Block visuals" class="space-y-px">
        <p class="flex items-baseline gap-1.5 px-2 pb-1 text-2xs font-semibold text-[var(--salp-text-muted)]">
          Visuals
        </p>
        <OutlineNav
          ariaLabel="Block visuals in the order they apply"
          groups={visualOrder()}
          value={props.value}
          onValueChange={props.onValueChange}
          onReorder={reorderVisuals}
          reorderLocked={!exposed().blockFile() || placedVisuals().length < 3}
        />
        <OutlineNav
          ariaLabel="Item and embedded looks"
          groups={otherVisuals()}
          value={props.value}
          onValueChange={props.onValueChange}
        />
      </section>
    </Show>
  )
}
