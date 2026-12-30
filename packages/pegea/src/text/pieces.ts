import type { Text } from './text'
import { isLeaf, type MaybeTree } from './tree'

/**
 * Visits all characters of a text in order. Unlike {@link Text.chunks}, it makes no objects for the
 * thousand small pieces that a bulk edit leaves behind. No part of the editor needs that, so it is
 * not in there.
 */
export function forEachPiece(text: Text, visit: (piece: string, offset: number) => void): void {
  let offset = 0
  const walk = (tree: MaybeTree): void => {
    if (!tree) return
    if (!isLeaf(tree)) {
      walk(tree.left)
      walk(tree.right)
      return
    }
    visit(tree.chunk.text.slice(tree.from, tree.from + tree.length), offset)
    offset += tree.length
  }
  walk(text['root'])
}
