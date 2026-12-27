import type { McStructureBlock } from '@salpland/ide-runtime/protocol'
import { transformBlockStates, type BlockTransform } from '@salpland/ide-runtime/browser'

export type BuilderTransform = BlockTransform

/** `block` turned or mirrored by the Rust block-state table; unrelated states stay as authored. */
export function transformBuilderBlock(
  block: McStructureBlock,
  transform: BuilderTransform
): McStructureBlock {
  return { ...block, states: transformBlockStates(block.name, block.states, transform) }
}
