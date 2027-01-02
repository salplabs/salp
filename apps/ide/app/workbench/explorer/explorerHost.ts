import type { KeySet } from '@salplabs/ui/key-set'
import type {
  FileIconAppearance,
  GitStatus,
  ProjectFileSystem
} from '@salplabs/ide-runtime/protocol'
import type { EntryChange } from '~/files/projectFiles'
import type { LatePart } from '~/shared/latePart'
import type { TextureCreateDraft } from '~/workbench/creation/textureCreateTarget'
import type { SidebarVanillaImport } from '~/vanillaPacks/vanillaImport'
import type { ProblemPathSummary } from '~/workbench/problems/problems'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type {
  PanelProject,
  SidebarFeatureGroups,
  SidebarFeatureDuplicate,
  SidebarOpenEditor,
  SidebarOpenOptions,
  SidebarClipboardTarget
} from '~/shell/sidebar/sidebarHost'

export type ExplorerHost = PanelProject & {
  readonly openers: readonly import('~/files/fileOpeners').FileOpenerDefinition[]
  featureGroups?: SidebarFeatureGroups
  duplicateFeature?: SidebarFeatureDuplicate
  vanillaImport?: LatePart<SidebarVanillaImport>
  /** Native owner publication for sidebar presentation; commands capture an operation below. */
  readProject?(): { id: string; fs: ProjectFileSystem } | null
  readonly projectName: string | undefined
  readonly projectPath: string | null
  readonly packRoots: Record<string, string>
  readonly worldRoots: readonly string[]
  /** Changes when the project file list or ignore rules change. */
  readonly refreshRevision: number
  revisionNow(): number
  listProjectFiles(): Promise<string[]> | string[]
  resolveFileIcon(path: string): FileIconAppearance
  readonly activePath: string | null
  readonly openEditors: readonly SidebarOpenEditor[]
  readonly unsavedPaths: KeySet
  /** Path the explorer should reveal and select (set by "Reveal in Explorer"). */
  readonly revealRequest: { path: string; serial: number } | null
  openFile(path: string, options?: SidebarOpenOptions): void | Promise<void>
  /** Run a registered file opener (`text`, `image`, `model-edit`, …). */
  openWith(openerId: string, path: string): void | Promise<void>
  /** Take over Edit → Cut, Copy and Paste; `null` hands them back to the editor. */
  setClipboardTarget?(target: SidebarClipboardTarget | null): void
  activateEditor(groupId: string, tabId: string): void
  closeEditors(editors: readonly SidebarOpenEditor[]): void
  revealInExplorer(path: string): void
  /** Set when the shell asks the explorer to start its inline create flow (File → New File). */
  readonly createRequest: { kind: 'file' | 'directory'; serial: number } | null

  readonly problems: ProblemPathSummary
  /** Files nothing in the project is known to use, with why; empty when hints are off. */
  readonly unusedFiles?: ReadonlyMap<string, string>

  /** Route OS files through the shell's project/archive and file-type importer. */
  importFiles?(files: readonly File[], destination?: string): Promise<void>
  pickImportFiles?(destination?: string): Promise<void>
  applyMutation(payload: EntryChange): Promise<void>
  revealInFileManager: ((path: string) => Promise<void>) | null
  createTexture(draft: TextureCreateDraft): void
  /** `name` is the file name without `.mcstructure`. */
  createStructure(directory: string, name?: string): void
  createJigsaw(directory: string): void
  createWorld(directory: string): void
  readonly gitStatus: GitStatus | null
  /**
   * Like `withDirtyGuard`, but only asks about and saves the files at `paths`. `action` gets the
   * edits that the user chose to discard.
   */
  withFileGuard(
    paths: readonly string[],
    action: (discarded?: DiscardedEdits) => void | Promise<void>,
    title: string,
    description: string
  ): Promise<boolean>
  /** Show the Search view scoped to a folder. */
  findInFolder(path: string): void
}
