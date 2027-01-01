import type { ProjectSearchMatch, ProjectSearchQuery } from '@salplabs/ide-runtime/protocol'
import type { PanelProject, SidebarOpenOptions } from '~/shell/sidebar/sidebarHost'
import type { ExplorerHost } from '~/workbench/explorer/explorerHost'

type SidebarSearchState = {
  loading: boolean
  error: string | null
  matches: readonly ProjectSearchMatch[]
  /** Query text to apply with the next Search focus request (e.g. the editor selection). */
  seed: string | null
  /** Include pattern to apply with the next Search focus request ("Find in Folder…"). */
  includeSeed: string | null
}

export type SearchHost = PanelProject &
  Pick<ExplorerHost, 'openFile' | 'revealInExplorer'> & {
    /** Live editor buffer when the file is open, otherwise the project file. */
    readText(path: string): Promise<string | null>
    readonly search: SidebarSearchState
    find(query: ProjectSearchQuery): Promise<void>
    replace(query: ProjectSearchQuery, replacement: string, paths: readonly string[]): Promise<void>
    clearSearch(): void
    openMatch(match: ProjectSearchMatch, options?: SidebarOpenOptions): void | Promise<void>
  }
