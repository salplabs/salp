import { vanillaPackFor } from '~/vanillaPacks/vanillaPackPaths'
import { isTextFilePath, requestInstalledVanillaCatalog } from '@salplabs/ide-runtime/browser'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import type { WorkspaceDocuments } from './useWorkspaceDocuments'
import { knownBedrockFileType, resolveBedrockFileType } from './bedrockFileTypes'
import { defaultEditorFor, editorCategoryFor, TEXT_EDITOR } from './editorDefaults'
import { preferenceSnapshot } from '~/settings/preferences'
import type { OpenedFileStore } from './openedFiles'
import type { OpenRequests } from './openRequests'

export const TEXTURE_SET = /\.texture_set\.jsonc?$/i

/** Finds out what a file is, and which editor it gets, while it opens. */
export function createOpeningFileType(
  documents: WorkspaceDocuments,
  openedFiles: OpenedFileStore | undefined,
  projectRoot?: () => string | null | undefined
) {
  function structureRoot(path?: string) {
    const vanilla = path && parseVanillaResourcePath(path)
    if (vanilla && path)
      return `${path.slice(0, -vanilla.path.length)}${vanillaPackFor('behaviorPack').canonical}`
    return path && openedFiles?.has(path) ? '__opened__' : projectRoot?.()
  }
  function target(path: string, fileType: string | null) {
    return { path, fileType, behaviorPackRoot: structureRoot(path) ?? undefined }
  }

  /** One read of a file in storage, for everything that an open needs its text for. */
  function storedText(opened: NonNullable<ReturnType<OpenRequests['ownerOf']>>, path: string) {
    let reading: Promise<string> | undefined
    return () => (reading ??= opened.fs.readText(path))
  }

  /** Whether an open is going to show the text of a file, as far as anyone can tell so early. */
  function showsStoredText(path: string, editorType?: string): boolean {
    if (!isTextFilePath(path) || documents.getResource(path)) return false
    const fileType = knownBedrockFileType(path)
    const opener = editorType
      ? documents.editors.findFileOpener(editorType)
      : fileType === undefined || TEXTURE_SET.test(path)
        ? undefined
        : preferredFileOpener(target(path, fileType))
    return !opener || !!opener.readsText
  }

  async function resolveFileType(
    path: string,
    readText: () => Promise<string>,
    isCurrent: () => boolean
  ): Promise<string | null> {
    if (!/\.jsonc?$/i.test(path)) return resolveBedrockFileType(path)
    const canonical = await documents.readResourceSource(path)
    if (!isCurrent()) return null
    if (canonical !== undefined) return resolveBedrockFileType(path, canonical)
    if (!openedFiles?.has(path)) {
      // Recognized project paths already select a definition without loading
      // their source twice through a contributed document opener.
      const known = await resolveBedrockFileType(path)
      if (!isCurrent() || known) return known
    }
    const source = await readText()
    if (!isCurrent()) return null
    const live = await documents.readResourceSource(path)
    return isCurrent() ? resolveBedrockFileType(path, live ?? source) : null
  }

  /** The user's default editor for this file type, else the contributed default; "Open With" bypasses both. */
  function preferredFileOpener(target: { path: string; fileType: string | null }) {
    const catalog = documents.editors
    const category = editorCategoryFor(catalog.categories, target)
    const preferred = defaultEditorFor(category, preferenceSnapshot().editorWorkflow)
    if (preferred === TEXT_EDITOR) return undefined
    if (!preferred) return catalog.openers.find(opener => opener.opensByDefault?.(target))
    const opener = catalog.findFileOpener(preferred, target)
    if (opener) return opener
    // A custom choice can be unavailable for this path.
    const fallback = category?.balanced
    return fallback && fallback !== preferred && fallback !== TEXT_EDITOR
      ? catalog.findFileOpener(fallback, target)
      : undefined
  }

  /**
   * Makes a vanilla file readable whose version hasn't been used yet. Returns nothing if there is
   * nothing to load, so that a tab that is open already shows at once.
   */
  function loadVanillaCatalog(path: string, isCurrent: () => boolean): Promise<void> | undefined {
    const vanilla = parseVanillaResourcePath(path)
    if (!vanilla || !openedFiles || openedFiles.hasVanillaCatalog(vanilla.version)) return undefined
    return requestInstalledVanillaCatalog(vanilla.version).then(catalog => {
      if (isCurrent()) openedFiles.registerVanillaCatalog(catalog)
    })
  }

  return {
    target,
    structureRoot,
    storedText,
    showsStoredText,
    resolveFileType,
    preferredFileOpener,
    loadVanillaCatalog
  }
}
