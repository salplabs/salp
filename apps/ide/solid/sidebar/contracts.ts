import type { SidebarHost } from '~/shared/sidebarHost'

/** Shared state used by every sidebar panel; services stay in the session owner. */
export type SidebarHostSnapshot = Pick<
  SidebarHost,
  'projectName' | 'projectKey' | 'focusRequest'
> & {
  hasProject: boolean
}
type MethodKey = {
  [K in keyof SidebarHost]-?: NonNullable<SidebarHost[K]> extends (...args: never[]) => unknown
    ? K
    : never
}[keyof SidebarHost]
/** The same domain operations for Explorer, Search, SCM, Worlds, and Extensions. */
export type SidebarServices = Pick<SidebarHost, MethodKey> & {
  getGit(): SidebarHost['git']
}
export const SIDEBAR_METHODS = [
  'listProjectFiles',
  'readText',
  'editorSelection',
  'resolveFileIcon',
  'openFile',
  'openWith',
  'activateEditor',
  'closeEditors',
  'revealInExplorer',
  'showPane',
  'importFiles',
  'pickImportFiles',
  'captureProjectOperation',
  'applyMutation',
  'notifyMutation',
  'revealInFileManager',
  'revealNativePath',
  'createTexture',
  'createStructure',
  'createJigsaw',
  'createWorld',
  'createServerWorld',
  'openServerPanel',
  'previewWorld',
  'exportWorldTemplate',
  'exportWorld',
  'refreshGitStatus',
  'setGitStatus',
  'openDiff',
  'worktreeChanged',
  'withDirtyGuard',
  'find',
  'replace',
  'clearSearch',
  'findInFolder',
  'openMatch'
] as const satisfies readonly MethodKey[]
