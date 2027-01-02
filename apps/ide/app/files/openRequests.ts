import { whenSettled } from '~/shared/settled'
import type { FileOpenRequest } from './fileOpeners'
import type { OpenedFileStore } from './openedFiles'
import { claimFocus } from '~/workbench/editor/openingFocus'
import type { WorkspaceDocuments } from './useWorkspaceDocuments'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'

export type BesideOptions = NonNullable<FileOpenRequest['beside']>

export type ExplorerOpenOptions = {
  preview?: boolean
  readonly?: boolean
  /** Background additions retain the current tab and editor focus. */
  activate?: boolean
  /** Activate the tab but leave keyboard focus where it is. */
  preserveFocus?: boolean
  beside?: BesideOptions
  forceText?: boolean
  /** Explicit contributed opener; resolved inside this request's current-owner fence. */
  editorType?: string
  /** Explicit independent views bypass the global existing-view route. */
  reuseExisting?: boolean
  /** Bind an asynchronous open to this existing group. */
  targetGroupId?: string
  relatedPaths?: readonly string[]
  /** A read of the same file that an outer open has started. */
  readText?: () => Promise<string>
  /** Additional ownership boundary for a retained feature-tab selection. */
  isCurrent?: () => boolean
}

/** An open that has started. */
export type StartedOpen = ExplorerOpenOptions & {
  opened: NonNullable<ReturnType<OpenRequests['ownerOf']>>
  request: number
  preview: boolean
  readText: () => Promise<string>
  isCurrent: () => boolean
}

export const reuseAcrossGroups = (options: ExplorerOpenOptions) =>
  options.reuseExisting !== false && !options.beside && !options.targetGroupId

export const canActivateExisting = (options: ExplorerOpenOptions) =>
  !options.editorType && options.activate !== false && reuseAcrossGroups(options)

/**
 * Which open counts. Files are read and editors loaded meanwhile, so that a click on another file, a
 * switch of the project or a move of the focus can come first.
 */
export function createOpenRequests(
  documents: WorkspaceDocuments,
  workspace: Pick<ReturnType<typeof useProjectWorkspace>, 'projectNow'>,
  openedFiles: OpenedFileStore | undefined
) {
  let latest = 0
  /** The open under way, and whether the tab that it activates may take the focus. */
  let opening: { request: number; mayFocus: () => boolean } | null = null

  /** The project, or the files that were opened without one. */
  const ownerOf = (path?: string) =>
    path && openedFiles?.has(path) ? openedFiles.owner : workspace.projectNow()

  /** Starts an open in the foreground. Those before it no longer count. */
  const begin = (): number => ++latest
  const isLatest = (request: number): boolean => request === latest

  /** Returns whether the file is still there, and its project still open. */
  function captureOwner(path: string): () => boolean {
    const opened = ownerOf(path)
    const { signal } = documents.controller
    const isThere = documents.resources.captureLocation(path)
    return () => !!opened && isThere() && ownerOf(path) === opened && !signal.aborted
  }

  /** Returns whether `options` still apply, such as the group to open in. */
  function capture(path: string, openOptions: ExplorerOpenOptions): () => boolean {
    const activation = captureOwner(path)
    const target = openOptions.targetGroupId
      ? documents.groupStore.getGroup(openOptions.targetGroupId)
      : null
    return () =>
      activation() &&
      (openOptions.isCurrent?.() ?? true) &&
      (!openOptions.targetGroupId ||
        Boolean(target && documents.groupStore.getGroup(openOptions.targetGroupId) === target))
  }

  /** Decides about the focus for one open, until the tab that it activated has settled. */
  async function withFocusPolicy<T>(
    { preserveFocus, activate }: ExplorerOpenOptions,
    open: () => Promise<T>
  ): Promise<T> {
    if (activate === false && !preserveFocus) return open()
    const mayFocus = preserveFocus ? () => false : claimFocus()
    const result = open()
    // The open claimed its request synchronously; effects of a tab it activated have yet to flush.
    const current = { request: latest, mayFocus }
    opening = current
    try {
      await result
      await whenSettled()
      return await result
    } finally {
      if (opening === current) opening = null
    }
  }

  /** Whether the tab activating now belongs to an open that leaves the focus alone. */
  function preservesFocus(): boolean {
    return opening?.request === latest && !opening.mayFocus()
  }

  return {
    ownerOf,
    begin,
    latestNow: () => latest,
    isLatest,
    /** The user chose a tab. What still opens doesn't count, and leaves the focus alone. */
    cancel() {
      latest++
      opening = null
    },
    captureOwner,
    capture,
    withFocusPolicy,
    preservesFocus
  }
}

export type OpenRequests = ReturnType<typeof createOpenRequests>
