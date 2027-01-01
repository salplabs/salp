/** Pure helpers for the World Sync panel — unit-tested without a renderer/DOM. */

import type { WorldSyncDirection, WorldSyncPlan } from '@salplabs/ide-runtime/protocol'

function describeSyncDirection(direction: WorldSyncDirection): string {
  return direction === 'push' ? 'Push' : 'Pull'
}

/** Label for the confirmation modal's primary action button. */
export function syncActionLabel(
  plan: Pick<WorldSyncPlan, 'direction' | 'destinationExists'>
): string {
  return plan.destinationExists ? 'Overwrite' : describeSyncDirection(plan.direction)
}
