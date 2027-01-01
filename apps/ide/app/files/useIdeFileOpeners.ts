import type { Accessor } from '@solidjs/signals'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import type { SalpDiagnostic } from '@salplabs/ide-runtime/browser/shell'
import {
  extensionDefaultOpener,
  isExtensionOpener,
  openWithExtension
} from '~/extensions/uiFileContributions'
import { createEditorPlacement } from '~/files/editorPlacement'
import { createFileNavigation, type EditorFocusHandle } from '~/files/fileNavigation'
import { createOpeningFileType, TEXTURE_SET } from '~/files/openingFileType'
import {
  createOpenRequests,
  type BesideOptions,
  type ExplorerOpenOptions
} from '~/files/openRequests'
import { createTextAndMedia } from '~/files/textAndMedia'
import type { FileOpenerHost, FileOpenRequest } from '~/shared/fileOpeners'
import type { ImageEditContext, ModelPreviewContext } from '~/shared/preview/previewContext'
import { vanillaPackFor } from '~/shared/vanillaPackPaths'
import { bedrockFileType } from '~/utils/bedrockFileTypes'
import type { OpenedFileStore } from '~/utils/openedFiles'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import type { FeatureTabEditorChoice } from '~/workbench/editor/featureTabMenuTypes'
import { mediaKindForPath } from '~/workbench/editor/mediaKinds'
import type { IdeDocuments } from './useIdeDocuments'
import type { useIdePanels } from '../shell/useIdePanels'
import type { useLanguageService } from '../language/useLanguageService'
import type { useProjectWorkspace } from '../project/useProjectWorkspace'
import { useToast } from '../shell/useToast'

type OpenWithOptions = Partial<Omit<FileOpenRequest, 'path' | 'fileType' | 'intent' | 'isCurrent'>>

export type IdeFileOpenersOptions = {
  workspace: ReturnType<typeof useProjectWorkspace>
  documents: IdeDocuments
  panels: ReturnType<typeof useIdePanels>
  languageService: ReturnType<typeof useLanguageService>
  modelPreviewContext: Accessor<ModelPreviewContext | null>
  textureContext: Accessor<ImageEditContext | null>
  requestFeatureGroup: (path: string) => Promise<{ seedIdentifier?: string | null }>
  editor: Accessor<EditorFocusHandle | null>
  structureRoot?: () => string | null | undefined
  openedFiles?: OpenedFileStore
  savedGroups?: {
    enabled(): boolean
    openForFile(path: string, isCurrent: () => boolean): Promise<string | null>
  }
}

type FileOpener = NonNullable<ReturnType<ReturnType<typeof editorCatalog>['findFileOpener']>>

/** An open that has started. */
type StartedOpen = ExplorerOpenOptions & {
  request: number
  preview: boolean
  readText: () => Promise<string>
  isCurrent: () => boolean
}

/** Decides which editor opens a file: one of a feature, of an extension, or the text editor. */
export function useIdeFileOpeners(options: IdeFileOpenersOptions) {
  const toast = useToast()
  const { workspace, documents, panels, editor, openedFiles } = options

  function fail(title: string, error: unknown): void {
    console.error(title, error)
    toast.add({
      title,
      description: error instanceof Error ? error.message : String(error),
      color: 'error'
    })
  }

  const requests = createOpenRequests(documents, workspace, openedFiles)
  const fileTypes = createOpeningFileType(documents, openedFiles)
  const placement = createEditorPlacement(documents, requests, editor)
  const { activateExisting, focusExisting, openedTabId } = placement
  const { openText, openMedia } = createTextAndMedia({
    documents,
    requests,
    placement,
    editor,
    fail
  })
  const { history, locationNow, selectTab, openFileLocation } = createFileNavigation({
    documents,
    projectNow: workspace.projectNow,
    requests,
    editor,
    startSession: placement.startSession,
    openFile,
    fail
  })

  const host: FileOpenerHost = {
    documents,
    project: requests.ownerOf,
    waitForLanguageIndex: () =>
      workspace.projectNow()
        ? options.languageService.waitForIndex().then(() => undefined)
        : Promise.resolve(),
    modelPreviewContext: () => options.modelPreviewContext(),
    textureContext: () => options.textureContext(),
    requestFeatureGroup: path => options.requestFeatureGroup(path),
    structureRoot: path => {
      const vanilla = path && parseVanillaResourcePath(path)
      if (vanilla && path)
        return `${path.slice(0, -vanilla.path.length)}${vanillaPackFor('behaviorPack').canonical}`
      return path && openedFiles?.has(path) ? '__opened__' : options.structureRoot?.()
    },
    showEditor: () => panels.showPanel('editor'),
    placeEditor: placement.placeEditor,
    openText: (path, textOptions) => openExplorerFile(path, { ...textOptions, forceText: true }),
    warn: (title, description) => toast.add({ title, description, color: 'warning' }),
    fail
  }

  /** Reserve a user navigation before an owner admits its view in the background. */
  function beginForegroundOpen(): () => boolean {
    const request = requests.begin()
    return () => requests.isLatest(request)
  }

  /** Explicit "Open With": run the named contributed opener. */
  function openWith(openerId: string, path: string, request?: OpenWithOptions) {
    return requests.withFocusPolicy({}, () => runOpener(openerId, path, request))
  }

  async function runOpener(openerId: string, path: string, request: OpenWithOptions = {}) {
    if (isExtensionOpener(openerId)) {
      if (!(await openWithExtension(openerId, path)))
        throw new Error(`No file opener registered for ${openerId}`)
      return
    }
    const requestId = requests.begin()
    const activation = requests.captureOwner(path)
    const isCurrent = () => activation() && requests.isLatest(requestId)
    const opener = editorCatalog().findFileOpener(openerId)
    if (!opener?.open) throw new Error(`No file opener registered for ${openerId}`)
    const opened = requests.ownerOf(path)
    if (!opened || !isCurrent()) return
    const loading = fileTypes.loadVanillaCatalog(path, isCurrent)
    if (loading) await loading
    if (!isCurrent()) return
    const readText = fileTypes.storedText(requests.ownerOf(path) ?? opened, path)
    // Whoever asks for the text hears of a failure.
    if (fileTypes.showsStoredText(path, openerId)) readText().catch(() => undefined)
    const fileType = await fileTypes.resolveFileType(path, readText, isCurrent)
    if (!isCurrent()) return
    const requestHost: FileOpenerHost = {
      ...host,
      openText: async (sourcePath, textOptions) => {
        await openFile(
          sourcePath,
          {
            ...textOptions,
            forceText: true,
            reuseExisting: false,
            readText: sourcePath === path ? readText : undefined,
            isCurrent
          },
          requestId
        )
      }
    }
    await opener.open(
      { path, fileType, intent: 'explicit', ...request, readText, isCurrent },
      requestHost
    )
  }

  /** Whether a saved tab group can open for this file, in place of an editor for it alone. */
  function mayOpenSavedGroup(path: string, openOptions: ExplorerOpenOptions): boolean {
    return (
      !!workspace.projectNow() &&
      !openedFiles?.has(path) &&
      !openOptions.editorType &&
      !openOptions.forceText &&
      !openOptions.beside &&
      !openOptions.targetGroupId &&
      openOptions.reuseExisting !== false &&
      openOptions.activate !== false
    )
  }

  /**
   * Plain open gesture: the first contributed opener that claims the file, else text or media.
   * Returns the ID of the tab that shows the file, or null if it didn't open.
   */
  async function openFile(
    path: string,
    openOptions: ExplorerOpenOptions = {},
    inheritedRequest?: number
  ): Promise<string | null> {
    const background = openOptions.activate === false
    const opened = requests.ownerOf(path)
    const ownerCurrent = requests.capture(path, openOptions)
    if (
      !opened ||
      !ownerCurrent() ||
      (!background && inheritedRequest !== undefined && !requests.isLatest(inheritedRequest))
    )
      return null
    // Contributed fallback opens continue the original gesture instead of
    // superseding the diagnostic or bookmark request that initiated them.
    const request = inheritedRequest ?? (background ? requests.latestNow() : requests.begin())
    const isCurrent = () => ownerCurrent() && (background || requests.isLatest(request))
    const loading = fileTypes.loadVanillaCatalog(path, isCurrent)
    if (loading) {
      await loading
      if (!isCurrent()) return null
    }
    panels.showPanel('editor')
    const savedGroups = options.savedGroups
    if (savedGroups?.enabled() && mayOpenSavedGroup(path, openOptions)) {
      const isGroupCurrent = () => isCurrent() && savedGroups.enabled()
      const grouped = await savedGroups.openForFile(path, isGroupCurrent)
      if (!isCurrent()) return null
      if (grouped) return focusExisting(grouped, isGroupCurrent, openOptions)
    }
    const existing = activateExisting(path, openOptions)
    if (existing) return focusExisting(existing, isCurrent, openOptions)
    const started: StartedOpen = {
      ...openOptions,
      request,
      preview: openOptions.preview ?? true,
      readText: openOptions.readText ?? fileTypes.storedText(opened, path),
      isCurrent
    }
    if (openOptions.forceText) {
      await openText(path, started, started.readText)
      return isCurrent() ? openedTabId(path, openOptions) : null
    }
    return openByType(path, started)
  }

  /** Opens a file in the editor for its type, which can need the text of the file to tell. */
  async function openByType(path: string, started: StartedOpen): Promise<string | null> {
    const { editorType, readText, isCurrent } = started
    // Whoever asks for the text hears of a failure.
    if (fileTypes.showsStoredText(path, editorType)) readText().catch(() => undefined)
    const mediaKind = mediaKindForPath(path)
    // Texture-set JSON stays a source document; the texture editor discovers it from the adjacent image.
    const textureSet = TEXTURE_SET.test(path)
    const fileType =
      mediaKind || /\.mcstructure$/i.test(path) || textureSet
        ? bedrockFileType(path)
        : await fileTypes.resolveFileType(path, readText, isCurrent)
    if (!isCurrent()) return null
    const existing = activateExisting(path, started)
    if (existing) return focusExisting(existing, isCurrent, started)
    const target = { path, fileType }
    const opener = editorType
      ? editorCatalog().findFileOpener(editorType)
      : textureSet
        ? undefined
        : fileTypes.preferredFileOpener(target)
    if (editorType && (!opener?.open || !opener.supports(target))) return null
    if (opener?.open) return openInFeature(opener, target, started)
    if (mediaKind === 'audio') await openMedia(path, started)
    else await openText(path, started, readText)
    return isCurrent() ? openedTabId(path, started) : null
  }

  /** Lets a feature open the file, and finds the tab that it used. */
  async function openInFeature(
    opener: FileOpener,
    target: { path: string; fileType: string | null },
    started: StartedOpen
  ): Promise<string | null> {
    const { path } = target
    const { targetGroupId, readText, isCurrent } = started
    let admittedTabId: string | null = null
    const requestHost: FileOpenerHost = {
      ...host,
      documents: placement.documentsFor(started, id => {
        admittedTabId = id
      }),
      placeEditor: editorPlacement => {
        if (isCurrent()) placement.placeRequestedEditor(started, editorPlacement)
      },
      openText: async (sourcePath, textOptions) => {
        admittedTabId = await openFile(
          sourcePath,
          {
            ...textOptions,
            forceText: true,
            targetGroupId,
            reuseExisting: started.reuseExisting,
            activate: started.activate,
            preserveFocus: started.preserveFocus,
            readText: sourcePath === path ? readText : undefined,
            isCurrent
          },
          started.request
        )
      }
    }
    if (targetGroupId) placement.placeRequestedEditor(started)
    await opener.open!(
      {
        ...target,
        intent: started.editorType ? 'explicit' : 'default',
        preview: started.preview,
        beside: started.beside,
        relatedPaths: started.relatedPaths,
        reuseAcrossGroups: started.reuseExisting !== false && !started.beside && !targetGroupId,
        readText,
        isCurrent
      },
      requestHost
    )
    if (!isCurrent()) return null
    const { groupStore } = documents
    if (admittedTabId) return groupStore.getTab(admittedTabId) ? admittedTabId : null
    // Some contributors only activate an existing view. Retain that route,
    // but never substitute a different editor variant for an explicit choice.
    const selected = openedTabId(path, started)
    const tab = selected && groupStore.getTab(selected)
    if (!tab || (targetGroupId && !groupStore.getGroup(targetGroupId)?.tabIds.includes(tab.id)))
      return null
    const matches = opener.matchesView
      ? opener.matchesView(tab, target)
      : opener.editorKind === tab.kind
    return matches ? selected : null
  }

  async function openExplorerFile(
    path: string,
    openOptions: ExplorerOpenOptions = {}
  ): Promise<void> {
    const isCurrent = requests.capture(path, openOptions)
    try {
      // An extension that claims the file opens it instead of an editor.
      const claimed =
        !openOptions.forceText && !openOptions.editorType && extensionDefaultOpener(path)
      if (claimed) {
        if (openOptions.activate !== false) beginForegroundOpen()
        await requests.withFocusPolicy(openOptions, () => openWithExtension(claimed.id, path))
        return
      }
      const origin = locationNow()
      const id = await requests.withFocusPolicy(openOptions, () => openFile(path, openOptions))
      if (
        id &&
        isCurrent() &&
        openOptions.activate !== false &&
        documents.groupStore.getActiveTab()?.id === id
      ) {
        const target = locationNow()
        if (target) history.record(origin, target)
      }
    } catch (cause) {
      if (isCurrent()) fail('Could not open file', cause)
    }
  }

  function openExplorerFileFromEditor(
    payload:
      | { path: string; preview?: boolean; beside?: BesideOptions; targetGroupId?: string }
      | string
  ) {
    if (typeof payload === 'string') {
      void openExplorerFile(payload, { preview: false })
      return
    }
    void openExplorerFile(payload.path, {
      preview: payload.preview ?? false,
      beside: payload.beside,
      targetGroupId: payload.targetGroupId
    })
  }

  async function openDiagnostic(diagnostic: SalpDiagnostic) {
    if (diagnostic.path) await openFileLocation(diagnostic.path, diagnostic.line, diagnostic.column)
  }

  /** The editors to choose from. Goes by the path alone, since a picker lists many files. */
  function fileEditorChoices(path: string): FeatureTabEditorChoice[] {
    const target = { path, fileType: bedrockFileType(path) }
    return editorCatalog()
      .openers.filter(opener => opener.open && opener.supports(target))
      .map(opener => ({
        id: opener.id,
        label: opener.label,
        icon: opener.icon,
        editorKind: opener.editorKind,
        ...(opener.matchesView && {
          viewIds: documents
            .tabs()
            .filter(tab => opener.matchesView!(tab, target))
            .map(tab => tab.id)
        })
      }))
  }

  return {
    navigation: history,
    selectTab,
    preservesFocus: requests.preservesFocus,
    beginForegroundOpen,
    fileEditorChoices,
    openWith,
    /** A diff brings its content along, so it opens like a file that has been read. */
    openDiff: (input: Parameters<typeof documents.openDiff>[0]) =>
      placement.admitRequestedEditor({}, () => documents.openDiff(input)),
    openExplorerFile,
    openExplorerFileInGroup: (
      path: string,
      groupId: string,
      isCurrent?: () => boolean,
      relatedPaths?: readonly string[],
      placement?: { activate?: boolean; editorType?: string }
    ) =>
      openFile(path, {
        preview: false,
        targetGroupId: groupId,
        isCurrent,
        relatedPaths,
        activate: placement?.activate,
        editorType: placement?.editorType,
        forceText: placement?.editorType === 'text'
      }),
    openExplorerFileAsText: async (
      path: string,
      textOptions?: Omit<ExplorerOpenOptions, 'forceText'>
    ): Promise<void> => {
      await openExplorerFile(path, { ...textOptions, forceText: true })
    },
    openExplorerFileFromEditor,
    openDiagnostic,
    openFileLocation,
    openWorldPreviewFile: (path: string) => openWith('world-preview', path)
  }
}
