import type { FileOpenerContribution, FileOpenRequest, FileOpenTarget } from '@salplabs/ide-core'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type { IdeAction } from '~/utils/actions'
import { bedrockFileType } from '~/utils/bedrockFileTypes'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { useIdeDocuments } from '~/composables/useIdeDocuments'
import type { ImageEditContext, ModelPreviewContext } from './preview/previewContext'

export type { FileOpenRequest, FileOpenTarget }

export type EditorPlacement = Pick<FileOpenRequest, 'beside' | 'split'>

/** Shell services available to contributed file openers. */
export type FileOpenerHost = {
  readonly documents: ReturnType<typeof useIdeDocuments>
  project(path?: string): {
    locationKey: string
    fs: Pick<OpenedProject['fs'], 'readText' | 'readBytes' | 'exists'>
  } | null
  languageReady(): boolean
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
  /** View kinds this opener admits, used for explicit per-editor group membership. */
  editorKinds?: readonly string[]
  /** Optional feature-owned distinction between view variants sharing one kind. */
  matchesView?(tab: IdeTab, target: FileOpenTarget): boolean
}

/** "Open With" actions for every opener that supports `target`. */
export function createFileOpenActions(
  target: FileOpenTarget,
  openers: readonly FileOpenerDefinition[],
  run: (opener: FileOpenerDefinition, path: string) => void | Promise<void>
): IdeAction[] {
  return openers.flatMap(opener => {
    if (!opener.supports(target)) return []
    return [
      {
        id: opener.actionId,
        title: opener.label,
        icon: opener.icon,
        when: () => opener.supports(target),
        run: () => run(opener, target.path)
      }
    ]
  })
}

export function openerSupports(
  openers: readonly FileOpenerDefinition[],
  id: string,
  path: string,
  fileType: string | null = bedrockFileType(path)
): boolean {
  return openers.find(opener => opener.id === id)?.supports({ path, fileType }) ?? false
}
