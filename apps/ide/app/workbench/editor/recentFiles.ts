import type { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { Cell } from '~/shared/cell'
import { type PersistentStorage, readStored, writeStored } from '~/shared/persistentStorage'
import { isExternalPath } from '~/workbench/recovery/recoveryCapture'
import { isReadonlyTab } from '~/workbench/resources/resourceAccess'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type { TabDescriptions } from '~/workbench/tabs/tabs'
import { documentPathSuffix, sameDocumentPath } from './documentIdentity'

const MAX_RECENT_FILES = 5

function parsePaths(stored: string | null): string[] {
  try {
    const paths: unknown = JSON.parse(stored ?? '[]')
    return Array.isArray(paths) ? paths.filter(path => typeof path === 'string') : []
  } catch {
    return []
  }
}

/** The file of the project that the tab edits, or null if it can't be reopened by its path. */
export function recentFilePath(
  tab: EditorTab | null,
  tabs: Pick<TabDescriptions, 'reopensByPath'>
): string | null {
  return tab && tabs.reopensByPath(tab) && !isReadonlyTab(tab) && !isExternalPath(tab.path)
    ? tab.path
    : null
}

/** The files that were open last in the project, newest first. They are stored in the browser. */
export class RecentFiles {
  private readonly cell = new Cell<readonly string[]>([])
  private key: string | null = null

  constructor(private readonly storage: PersistentStorage | null) {}

  paths = () => this.cell.value

  /** Reads the files of another project. There are none without a project. */
  openProject(id: string | null): void {
    this.key = id && `salp.recentFiles.${id}`
    this.cell.set(this.key ? parsePaths(readStored(this.storage, this.key)) : [])
  }

  add(path: string): void {
    if (this.cell.now[0] === path) return
    this.set([path, ...this.cell.now.filter(other => !sameDocumentPath(other, path))])
  }

  /** Follows a moved file or folder and the files that move with it. */
  move(move: WorkspaceMove): void {
    this.change(path => move.destination(path) ?? path)
  }

  /** Forgets a file, or the files of a folder. */
  remove(path: string): void {
    this.change(other => (documentPathSuffix(other, path) === null ? other : null))
  }

  private change(next: (path: string) => string | null): void {
    const before = this.cell.now
    const after = before.map(next).filter(path => path !== null)
    if (after.length !== before.length || after.some((path, index) => path !== before[index]))
      this.set(after)
  }

  private set(paths: readonly string[]): void {
    if (!this.key) return
    const kept = paths.slice(0, MAX_RECENT_FILES)
    this.cell.set(kept)
    writeStored(this.storage, this.key, JSON.stringify(kept))
  }
}
