import type { GitDiff, GitStatus, ProjectGit } from '@salplabs/ide-runtime/protocol'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { PanelProject } from '~/shell/sidebar/sidebarHost'
import type { ExplorerHost } from '~/workbench/explorer/explorerHost'

export type SourceControlHost = PanelProject &
  Pick<
    ExplorerHost,
    | 'gitStatus'
    | 'openFile'
    | 'revealInExplorer'
    | 'applyMutation'
    | 'packRoots'
    | 'resolveFileIcon'
  > & {
    subscribeProjectChange?(listener: () => void): () => void
    readonly git: ProjectGit | null
    refreshGitStatus(): Promise<GitStatus | null>
    openDiff(diff: GitDiff, originalPath?: string | null): void
    /** Re-read working tree files after checkout/pull/discard. */
    worktreeChanged(): void | Promise<void>
    withDirtyGuard(
      action: () => void | Promise<void>,
      title?: string,
      description?: string
    ): Promise<boolean>
    /** The unsaved edits in the files at `paths`, which can be folders, for a dialog that drops them. */
    unsavedEditsNow(paths: readonly string[]): DiscardedEdits
  }
