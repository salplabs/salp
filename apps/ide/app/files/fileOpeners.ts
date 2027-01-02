import type { FileOpenerContribution, FileOpenRequest, FileOpenTarget } from '@salplabs/ide-core'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type { AppAction } from '~/shell/actions/actions'
import { bedrockFileType } from './bedrockFileTypes'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import type { WorkspaceDocuments } from './useWorkspaceDocuments'
import type { ImageEditContext, ModelPreviewContext } from '~/workbench/preview/previewContext'

export type { FileOpenRequest, FileOpenTarget }

export type EditorPlacement = Pick<FileOpenRequest, 'beside' | 'split'>

/** Shell services available to contributed file openers. */
export type FileOpenerHost = {
  readonly documents: WorkspaceDocuments
  project(path?: string): {
    locationKey: string
    fs: Pick<OpenedProject['fs'], 'readText' | 'readBytes' | 'exists'>
  } | null
  waitForLanguageIndex(): Promise<void>
  modelPreviewContext(): ModelPreviewContext | null
  textureContext(): ImageEditContext | null
  requestFeatureGroup(path: string): Promise<{ seedIdentifier?: string | null }>
  /** Configured behavior-pack root that confines structure editing. */
  structureRoot(path?: string): string | null | undefined
  showEditor(): void
  /** Honour `beside`, otherwise move to (or create) the other editor group when `split`. */
  placeEditor(placement: EditorPlacement): void
  openText(
    path: string,
    options?: { preview?: boolean; beside?: FileOpenRequest['beside'] }
  ): Promise<void>
  warn(title: string, description: string): void
  fail(title: string, error: unknown): void
}

export type FileOpenerDefinition = FileOpenerContribution<FileOpenerHost> & {
  /** Whether it opens the text that the host reads, so that the read can start at once. */
  readsText?: boolean
  /** Optional feature-owned distinction between view variants sharing one kind. */
  matchesView?(tab: EditorTab, target: FileOpenTarget): boolean
}

export function canOpen(opener: FileOpenerDefinition, target: FileOpenTarget) {
  return !!opener.open && opener.supports(target)
}

export function supportedOpeners<T extends FileOpenerDefinition>(
  openers: readonly T[],
  target: FileOpenTarget
) {
  return openers.filter(opener => canOpen(opener, target))
}

/** "Open With" actions for every opener that supports `target`. */
export function createFileOpenActions(
  target: FileOpenTarget,
  openers: readonly FileOpenerDefinition[],
  run: (opener: FileOpenerDefinition, path: string) => void | Promise<void>
): AppAction[] {
  return supportedOpeners(openers, target).map(opener => ({
    id: opener.actionId,
    title: opener.label,
    icon: opener.icon,
    when: () => opener.supports(target),
    run: () => run(opener, target.path)
  }))
}

export function openerSupports(
  openers: readonly FileOpenerDefinition[],
  id: string,
  path: string,
  fileType: string | null = bedrockFileType(path)
): boolean {
  return openers.find(opener => opener.id === id)?.supports({ path, fileType }) ?? false
}
