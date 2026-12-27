import { facingCode } from '@salpland/ide-runtime/browser'
import type { Face, StudioBlock } from './studioTypes'

const FACING_KEYS = ['facing_direction', 'minecraft:facing_direction'] as const

/** Blocks that point somewhere through a numeric `facing_direction` state (jigsaws, observers, …). */
export function isDirectionalBlock(block: StudioBlock | null | undefined): boolean {
  if (!block) return false
  if (block.name === 'minecraft:jigsaw' || block.name.endsWith(':jigsaw')) return true
  return FACING_KEYS.some(key => typeof block.states?.[key] === 'number')
}

/** Point a directional block toward `facing`; other blocks are returned unchanged. */
export function orientBlock(block: StudioBlock, facing: Face): StudioBlock {
  if (!isDirectionalBlock(block)) return block
  const key = FACING_KEYS.find(candidate => candidate in (block.states ?? {})) ?? 'facing_direction'
  return { ...block, states: { ...block.states, [key]: facingCode(facing) } }
}
