import type { ProjectOperation } from '~/project/projectOperation'
import { projectMetadataIo } from '~/project/projectMetadata'
import { SAVED_TAB_GROUPS_FILE, type SavedTabGroupIo } from '~/workbench/tabs/savedTabGroups'

/** Metadata writes retain their outcome while publication stays activation-owned. */
export function projectSavedTabGroupIo(
  operation: ProjectOperation,
  refreshGitStatus: () => Promise<unknown>
): SavedTabGroupIo {
  return projectMetadataIo(operation, SAVED_TAB_GROUPS_FILE, 'saved-group', refreshGitStatus)
}
