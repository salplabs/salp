import { createLocationHistory, type DocumentLocation } from '~/utils/locationHistory'
import { useToast } from '~/composables/useToast'
import type { Accessor } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'
import type { SalpDiagnostic } from '@salplabs/ide-runtime/browser/shell'
import { mediaKindForPath, mimeForPath } from '~/workbench/editor/mediaKinds'
import { ideContributions } from '~/workbench/editor/ideComposition'
import {
  extensionDefaultOpener,
  isExtensionOpener,
  openWithExtension
} from '~/extensions/uiFileContributions'
import type { EditorPlacement, FileOpenerHost, FileOpenRequest } from '~/shared/fileOpeners'
import type { ImageEditContext, ModelPreviewContext } from '~/shared/preview/previewContext'
import {
  bedrockFileType,
  knownBedrockFileType,
  resolveBedrockFileType
} from '~/utils/bedrockFileTypes'
import { defaultEditorFor, TEXT_EDITOR } from '~/utils/editorDefaults'
import { preferenceSnapshot } from '~/utils/idePreferences'
import type { useIdeDocuments } from './useIdeDocuments'
import type { useIdePanels } from './useIdePanels'
import type { useLanguageService } from './useLanguageService'
import type { useProjectWorkspace } from './useProjectWorkspace'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { claimFocus } from '~/workbench/editor/openingFocus'
import type { FeatureTabEditorChoice } from '~/workbench/editor/featureTabMenuTypes'
import type { OpenedFileStore } from '~/utils/openedFiles'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { vanillaPackFor } from '~/shared/vanillaPackPaths'
import { isTextFilePath, requestInstalledVanillaCatalog } from '@salplabs/ide-runtime/browser'

type EditorFocusHandle = {
  focusEditor?: () => void
  revealPath?: (
    path: string,
    line?: number,
    column?: number,
    tabId?: string,
    isCurrent?: () => boolean
  ) => Promise<void> | void
}

type BesideOptions = NonNullable<FileOpenRequest['beside']>

type ExplorerOpenOptions = {
  preview?: boolean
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

type OpenWithOptions = Partial<Omit<FileOpenRequest, 'path' | 'fileType' | 'intent' | 'isCurrent'>>

export type IdeFileOpenersOptions = {
  workspace: ReturnType<typeof useProjectWorkspace>
  documents: ReturnType<typeof useIdeDocuments>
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

const TEXTURE_SET = /\.texture_set\.jsonc?$/i

/** Routes project paths to text/media editors or to the contributed feature openers. */
export function useIdeFileOpeners(options: IdeFileOpenersOptions) {
  const toast = useToast()
  const { workspace, documents, panels, editor } = options
  let activationRequest = 0
  /** The open under way, and whether the tab that it activates may take the focus. */
  let opening: { request: number; mayFocus: () => boolean } | null = null
  const fileOwner = (path?: string) =>
    path && options.openedFiles?.has(path) ? options.openedFiles.owner : workspace.currentProject()

  function placeEditor({ beside, split }: EditorPlacement) {
    if (beside) {
      if (!documents.createGroupBeside(beside.groupId, beside.side))
        documents.focusGroup(beside.groupId)
      return
    }
    if (!split) return
    const focusedId = documents.groupStore.getFocusedGroupId()
    const other = documents.groupStore.listGroups().find(group => group.id !== focusedId)
    if (other) documents.focusGroup(other.id)
    else documents.createGroupBeside(focusedId, 'after')
  }

  const host: FileOpenerHost = {
    documents,
    project: fileOwner,
    languageReady: () => Boolean(options.languageService.connection[0]()),
    waitForLanguageIndex: () =>
      workspace.currentProject()
        ? options.languageService.waitForIndex().then(() => undefined)
        : Promise.resolve(),
    modelPreviewContext: () => options.modelPreviewContext(),
    textureContext: () => options.textureContext(),
    requestFeatureGroup: path => options.requestFeatureGroup(path),
    structureRoot: path => {
      const vanilla = path && parseVanillaResourcePath(path)
      if (vanilla && path)
        return `${path.slice(0, -vanilla.path.length)}${vanillaPackFor('behaviorPack').canonical}`
      return path && options.openedFiles?.has(path) ? '__opened__' : options.structureRoot?.()
    },
    showEditor: () => panels.showPanel('editor'),
    placeEditor,
    openText: (path, textOptions) => openExplorerFile(path, { ...textOptions, forceText: true }),
    warn: (title, description) => toast.add({ title, description, color: 'warning' }),
    fail: (title, error) => {
      console.error(title, error)
      toast.add({
        title,
        description: error instanceof Error ? error.message : String(error),
        color: 'error'
      })
    }
  }

  /** Reserve a user navigation before an owner admits its view in the background. */
  function beginForegroundOpen(): () => boolean {
    const request = ++activationRequest
    return () => request === activationRequest
  }

  function captureOpenActivation(path: string): () => boolean {
    const opened = fileOwner(path)
    const sources = documents.controller.sources
    return () =>
      !!opened &&
      fileOwner(path) === opened &&
      sources.active &&
      documents.controller.sources === sources
  }

  /** One read of a file in storage, for everything that an open needs its text for. */
  function storedText(opened: NonNullable<ReturnType<typeof fileOwner>>, path: string) {
    let reading: Promise<string> | undefined
    return () => (reading ??= opened.fs.readText(path))
  }

  /** Whether an open is going to show the text of a file, as far as anyone can tell so early. */
  function showsStoredText(path: string, editorType?: string): boolean {
    if (!isTextFilePath(path) || documents.getResource(path)) return false
    const fileType = knownBedrockFileType(path)
    const opener = editorType
      ? ideContributions().findFileOpener(editorType)
      : fileType === undefined || TEXTURE_SET.test(path)
        ? undefined
        : preferredFileOpener({ path, fileType })
    return !opener || !!opener.readsText
  }

  async function resolveOpeningFileType(
    path: string,
    readText: () => Promise<string>,
    isCurrent: () => boolean
  ): Promise<string | null> {
    if (!/\.jsonc?$/i.test(path)) return resolveBedrockFileType(path)
    const canonical = await documents.readResourceSource(path)
    if (!isCurrent()) return null
    if (canonical !== undefined) return resolveBedrockFileType(path, canonical)
    if (!options.openedFiles?.has(path)) {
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
    const preferred = defaultEditorFor(target, preferenceSnapshot().editorWorkflow)
    if (preferred === TEXT_EDITOR) return undefined
    const opener = preferred ? ideContributions().findFileOpener(preferred) : undefined
    return opener?.open && opener.supports(target)
      ? opener
      : ideContributions().defaultFileOpener(target)
  }

  /** Explicit "Open With": run the named contributed opener. */
  function openWith(openerId: string, path: string, request?: OpenWithOptions) {
    return withFocusPolicy({}, () => runOpener(openerId, path, request))
  }

  async function runOpener(openerId: string, path: string, request: OpenWithOptions = {}) {
    if (isExtensionOpener(openerId)) {
      if (!(await openWithExtension(openerId, path)))
        throw new Error(`No file opener registered for ${openerId}`)
      return
    }
    const requestId = ++activationRequest
    const activation = captureOpenActivation(path)
    const isCurrent = () => activation() && requestId === activationRequest
    const opener = ideContributions().findFileOpener(openerId)
    if (!opener?.open) throw new Error(`No file opener registered for ${openerId}`)
    const opened = fileOwner(path)
    if (!opened || !isCurrent()) return
    const vanilla = parseVanillaResourcePath(path)
    if (vanilla && options.openedFiles && !options.openedFiles.hasVanillaCatalog(vanilla.version)) {
      const catalog = await requestInstalledVanillaCatalog(vanilla.version)
      if (!isCurrent()) return
      options.openedFiles.registerVanillaCatalog(catalog)
    }
    const readText = storedText(fileOwner(path) ?? opened, path)
    // Whoever asks for the text hears of a failure.
    if (showsStoredText(path, openerId)) readText().catch(() => undefined)
    const fileType = await resolveOpeningFileType(path, readText, isCurrent)
    if (!isCurrent()) return
    const requestHost: FileOpenerHost = {
      ...host,
      openText: async (sourcePath, textOptions) => {
        await openExplorerFileResult(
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

  /**
   * Creates the session of the tab that shows now, unless its editor still has to load. The toolbar
   * and the pane then change once, along with the tab.
   */
  function startSession(): void {
    const tab = documents.groupStore.getActiveTab()
    if (!tab || !documents.tabHost.hasDefinition(tab.kind)) return
    try {
      documents.tabHost.acquire(tab)
    } catch {
      // The pane tries it again, and shows what is wrong.
    }
  }

  function placeRequestedEditor(
    openOptions: ExplorerOpenOptions,
    placement: EditorPlacement = {}
  ): void {
    // Background connected-file preparation must not hold pane focus while it awaits IO.
    if (openOptions.activate === false) return
    if (openOptions.targetGroupId) documents.focusGroup(openOptions.targetGroupId)
    else placeEditor(placement)
  }

  function admitRequestedEditor<T>(
    openOptions: ExplorerOpenOptions,
    admit: () => T,
    placement: EditorPlacement = {}
  ): T {
    const focused = documents.groupStore.getFocusedGroupId()
    if (openOptions.activate === false && openOptions.targetGroupId)
      documents.focusGroup(openOptions.targetGroupId)
    else placeRequestedEditor(openOptions, placement)
    try {
      const admitted = admit()
      if (openOptions.activate !== false) startSession()
      return admitted
    } finally {
      if (
        openOptions.activate === false &&
        documents.groupStore.getFocusedGroupId() !== focused &&
        documents.groupStore.getGroup(focused)
      )
        documents.focusGroup(focused)
    }
  }

  /** Opening an existing member activates its authored view and owning tab group without IO. */
  function activateExisting(
    path: string,
    openOptions: ExplorerOpenOptions,
    kind?: Parameters<typeof documents.tabGroups.activatePath>[1]
  ): string | null {
    if (
      openOptions.editorType ||
      openOptions.activate === false ||
      openOptions.reuseExisting === false ||
      openOptions.beside ||
      openOptions.targetGroupId
    )
      return null
    const id = documents.tabGroups.activatePath(
      path,
      kind ?? (openOptions.forceText ? 'file' : undefined)
    )
    if (!id) return null
    if (openOptions.preview === false) documents.pinTab(id)
    startSession()
    return id
  }

  async function focusExisting(
    id: string,
    isCurrent: () => boolean,
    openOptions: ExplorerOpenOptions
  ): Promise<string | null> {
    await whenSettled()
    if (!isCurrent()) return null
    if (!openOptions.preserveFocus && !preservesFocus()) editor()?.focusEditor?.()
    return id
  }

  function openedTabId(path: string, openOptions: ExplorerOpenOptions): string | null {
    if (openOptions.activate === false) {
      const group = documents.groupStore.getGroup(
        openOptions.targetGroupId ?? documents.groupStore.getFocusedGroupId()
      )
      return (
        [...(group?.tabIds ?? [])].reverse().find(id => {
          const tab = documents.groupStore.getTab(id)
          return (
            tab &&
            documents.tabHost.representedPaths(tab).some(source => sameDocumentPath(source, path))
          )
        }) ?? null
      )
    }
    const tab = documents.groupStore.getActiveTab()
    return tab &&
      documents.tabHost.representedPaths(tab).some(source => sameDocumentPath(source, path))
      ? tab.id
      : null
  }

  function currentOpenRequest(path: string, openOptions: ExplorerOpenOptions): () => boolean {
    const activation = captureOpenActivation(path)
    const target = openOptions.targetGroupId
      ? documents.groupStore.getGroup(openOptions.targetGroupId)
      : null
    return () =>
      activation() &&
      (openOptions.isCurrent?.() ?? true) &&
      (!openOptions.targetGroupId ||
        Boolean(target && documents.groupStore.getGroup(openOptions.targetGroupId) === target))
  }

  async function openMedia(
    path: string,
    kind: 'audio',
    openOptions: ExplorerOpenOptions & { preview: boolean }
  ) {
    const opened = fileOwner(path)
    const isCurrent = currentOpenRequest(path, openOptions)
    if (!opened || !isCurrent()) return
    let objectUrl: string | undefined
    let retained = false
    try {
      const bytes = new Uint8Array(await opened.fs.readBytes(path))
      if (!isCurrent()) return
      const existing = activateExisting(path, openOptions, kind)
      if (existing) {
        await focusExisting(existing, isCurrent, openOptions)
        return
      }
      objectUrl = URL.createObjectURL(new Blob([bytes.buffer], { type: mimeForPath(path) }))
      if (!isCurrent()) return
      const result = admitRequestedEditor(
        openOptions,
        () =>
          documents.openMedia({
            path,
            kind,
            objectUrl: objectUrl!,
            mime: mimeForPath(path),
            preview: openOptions.preview,
            activate: openOptions.activate
          }),
        { beside: openOptions.beside }
      )
      retained = result.tab.objectUrl === objectUrl
    } catch (error) {
      if (isCurrent()) host.fail('Could not open media', error)
    } finally {
      if (objectUrl && !retained) URL.revokeObjectURL(objectUrl)
    }
  }

  async function openText(
    path: string,
    openOptions: ExplorerOpenOptions & { preview: boolean },
    readText: () => Promise<string>
  ) {
    const opened = fileOwner(path)
    const isCurrent = currentOpenRequest(path, openOptions)
    if (!opened || !isCurrent()) return
    try {
      const existing = documents.getByPath(path)
      let content: string | undefined
      if (!existing || !openOptions.preview) {
        content = await documents.readResourceSource(path)
        if (!isCurrent()) return
        if (content === undefined) {
          content = await readText()
          if (!isCurrent()) return
          content = (await documents.readResourceSource(path)) ?? content
          if (!isCurrent()) return
        }
      }
      const active = activateExisting(path, openOptions, 'file')
      if (active) {
        await focusExisting(active, isCurrent, openOptions)
        return
      }
      if (!isCurrent()) return
      admitRequestedEditor(
        openOptions,
        () => {
          if (
            openOptions.activate !== false &&
            existing &&
            openOptions.preview &&
            openOptions.reuseExisting !== false &&
            !openOptions.beside &&
            !openOptions.targetGroupId
          )
            documents.setActive(existing.id)
          else
            documents.open({
              path,
              content: content ?? '',
              dirty: documents.getResource(path)?.dirty.value ?? false,
              preview: openOptions.preview,
              activate: openOptions.activate,
              reuseAcrossGroups:
                openOptions.reuseExisting !== false &&
                !openOptions.beside &&
                !openOptions.targetGroupId
            })
        },
        { beside: openOptions.beside }
      )
      await whenSettled()
      if (
        isCurrent() &&
        openOptions.activate !== false &&
        !openOptions.preserveFocus &&
        !preservesFocus()
      )
        editor()?.focusEditor?.()
    } catch (error) {
      if (isCurrent()) host.fail('Could not open file', error)
    }
  }

  /** Plain open gesture: the first contributed opener that claims the file, else text or media. */
  async function openExplorerFileResult(
    path: string,
    openOptions: ExplorerOpenOptions = {},
    inheritedRequest?: number
  ): Promise<string | null> {
    const opened = fileOwner(path)
    const ownerCurrent = currentOpenRequest(path, openOptions)
    if (
      !opened ||
      !ownerCurrent() ||
      (openOptions.activate !== false &&
        inheritedRequest !== undefined &&
        inheritedRequest !== activationRequest)
    )
      return null
    // Contributed fallback opens continue the original gesture instead of
    // superseding the diagnostic or bookmark request that initiated them.
    const request =
      inheritedRequest ?? (openOptions.activate === false ? activationRequest : ++activationRequest)
    const isCurrent = () =>
      ownerCurrent() && (openOptions.activate === false || request === activationRequest)
    const vanilla = parseVanillaResourcePath(path)
    if (vanilla && options.openedFiles && !options.openedFiles.hasVanillaCatalog(vanilla.version)) {
      const catalog = await requestInstalledVanillaCatalog(vanilla.version)
      if (!isCurrent()) return null
      options.openedFiles.registerVanillaCatalog(catalog)
    }
    panels.showPanel('editor')
    const preview = openOptions.preview ?? true
    const savedGroups = options.savedGroups
    if (
      savedGroups?.enabled() &&
      workspace.currentProject() &&
      !options.openedFiles?.has(path) &&
      !openOptions.editorType &&
      !openOptions.forceText &&
      !openOptions.beside &&
      !openOptions.targetGroupId &&
      openOptions.reuseExisting !== false &&
      openOptions.activate !== false
    ) {
      const grouped = await savedGroups.openForFile(
        path,
        () => isCurrent() && request === activationRequest && savedGroups.enabled()
      )
      if (!isCurrent() || request !== activationRequest) return null
      if (grouped)
        return focusExisting(
          grouped,
          () => isCurrent() && request === activationRequest && savedGroups.enabled(),
          openOptions
        )
    }
    const existing = activateExisting(path, openOptions)
    if (existing) return focusExisting(existing, isCurrent, openOptions)
    const readText = openOptions.readText ?? storedText(opened, path)
    if (!openOptions.forceText) {
      if (showsStoredText(path, openOptions.editorType)) readText().catch(() => undefined)
      const mediaKind = mediaKindForPath(path)
      // Texture-set JSON stays a source document; the texture editor discovers it from the adjacent image.
      const fileType =
        mediaKind || /\.mcstructure$/i.test(path) || TEXTURE_SET.test(path)
          ? bedrockFileType(path)
          : await resolveOpeningFileType(path, readText, isCurrent)
      if (!isCurrent()) return null
      const existing = activateExisting(path, openOptions)
      if (existing) return focusExisting(existing, isCurrent, openOptions)
      const opener = openOptions.editorType
        ? ideContributions().findFileOpener(openOptions.editorType)
        : TEXTURE_SET.test(path)
          ? undefined
          : preferredFileOpener({ path, fileType })
      if (openOptions.editorType && (!opener?.open || !opener.supports({ path, fileType })))
        return null
      if (opener?.open) {
        let admittedTabId: string | null = null
        // Feature sources may attach after admission; the returned view is the
        // authoritative member, independent of lazy resource-path discovery.
        const admitted = <T extends { tab: { id: string } }>(result: T): T => {
          admittedTabId = result.tab.id
          return result
        }
        const scopedDocuments = Object.create(documents) as typeof documents
        scopedDocuments.openEditorTab = (candidate, reuse, placement) => {
          activateExisting(
            candidate.lifecycle?.viewPath?.(candidate) ?? candidate.path,
            openOptions,
            candidate.kind
          )
          return admitted(
            admitRequestedEditor(openOptions, () =>
              documents.openEditorTab(candidate, reuse, {
                ...placement,
                preserveViewIdentity: true,
                activate: openOptions.activate ?? placement?.activate
              })
            )
          )
        }
        scopedDocuments.open = input =>
          admitted(
            admitRequestedEditor(openOptions, () =>
              documents.open({ ...input, activate: openOptions.activate ?? input.activate })
            )
          )
        scopedDocuments.openSourceEditor = (input, createTab) =>
          admitted(
            admitRequestedEditor(openOptions, () =>
              documents.openSourceEditor(
                { ...input, activate: openOptions.activate ?? input.activate },
                createTab
              )
            )
          )
        scopedDocuments.openMedia = input =>
          admitted(
            admitRequestedEditor(openOptions, () =>
              documents.openMedia({ ...input, activate: openOptions.activate ?? input.activate })
            )
          )
        const requestHost: FileOpenerHost = {
          ...host,
          documents: scopedDocuments,
          placeEditor: placement => {
            if (isCurrent()) placeRequestedEditor(openOptions, placement)
          },
          openText: async (sourcePath, textOptions) => {
            admittedTabId = await openExplorerFileResult(
              sourcePath,
              {
                ...textOptions,
                forceText: true,
                targetGroupId: openOptions.targetGroupId,
                reuseExisting: openOptions.reuseExisting,
                activate: openOptions.activate,
                preserveFocus: openOptions.preserveFocus,
                readText: sourcePath === path ? readText : undefined,
                isCurrent
              },
              request
            )
          }
        }
        if (openOptions.targetGroupId) placeRequestedEditor(openOptions)
        await opener.open(
          {
            path,
            fileType,
            intent: openOptions.editorType ? 'explicit' : 'default',
            preview,
            beside: openOptions.beside,
            relatedPaths: openOptions.relatedPaths,
            reuseAcrossGroups:
              openOptions.reuseExisting !== false &&
              !openOptions.beside &&
              !openOptions.targetGroupId,
            readText,
            isCurrent
          },
          requestHost
        )
        if (!isCurrent()) return null
        if (admittedTabId) return documents.groupStore.getTab(admittedTabId) ? admittedTabId : null
        // Some contributors only activate an existing view. Retain that route,
        // but never substitute a different editor variant for an explicit choice.
        const selected = openedTabId(path, openOptions)
        const selectedTab = selected && documents.groupStore.getTab(selected)
        if (
          !selectedTab ||
          (openOptions.targetGroupId &&
            !documents.groupStore
              .getGroup(openOptions.targetGroupId)
              ?.tabIds.includes(selectedTab.id))
        )
          return null
        const matches = opener.matchesView
          ? opener.matchesView(selectedTab, { path, fileType })
          : !opener.editorKinds || opener.editorKinds.includes(selectedTab.kind)
        return matches ? selected : null
      }
      if (mediaKind === 'audio') {
        await openMedia(path, mediaKind, { ...openOptions, preview, isCurrent })
        return isCurrent() ? openedTabId(path, openOptions) : null
      }
    }
    await openText(path, { ...openOptions, preview, isCurrent }, readText)
    return isCurrent() ? openedTabId(path, openOptions) : null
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
    const current = { request: activationRequest, mayFocus }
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
    return opening?.request === activationRequest && !opening.mayFocus()
  }

  async function openExplorerFile(
    path: string,
    openOptions: ExplorerOpenOptions = {}
  ): Promise<void> {
    const isCurrent = currentOpenRequest(path, openOptions)
    try {
      // An extension that claims the file opens it instead of an editor.
      const claimed =
        !openOptions.forceText && !openOptions.editorType && extensionDefaultOpener(path)
      if (claimed) {
        if (openOptions.activate !== false) beginForegroundOpen()
        await withFocusPolicy(openOptions, () => openWithExtension(claimed.id, path))
        return
      }
      const origin = currentLocation()
      const id = await withFocusPolicy(openOptions, () => openExplorerFileResult(path, openOptions))
      if (
        id &&
        isCurrent() &&
        openOptions.activate !== false &&
        documents.groupStore.getActiveTab()?.id === id
      ) {
        const target = currentLocation()
        if (target) navigation.record(origin, target)
      }
    } catch (cause) {
      if (isCurrent()) host.fail('Could not open file', cause)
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

  function currentLocation(requireSelection = false): DocumentLocation | null {
    const tab = documents.groupStore.getActiveTab()
    if (!tab?.path) return null
    const text = documents.getResource(tab.path)?.document.text
    const state = documents.tabState.current<{
      textSelection?: { ranges?: Array<{ head?: number }>; main?: number }
    }>(tab.id)
    const selection = state?.textSelection
    const head = selection?.ranges?.[selection.main ?? 0]?.head
    if (requireSelection && head == null) return null
    const offset = Math.max(0, Math.min(text?.length ?? 0, head ?? 0))
    const line = text?.lineAt(offset) ?? 0
    return {
      path: tab.path,
      line: line + 1,
      column: offset - (text?.lineStart(line) ?? 0) + 1,
      tabId: tab.id
    }
  }
  const navigation = createLocationHistory({
    scope: workspace.currentProject,
    current: () => currentLocation(true),
    open: (location, current) =>
      openFileLocation(location.path, location.line, location.column, current, {
        record: false,
        tabId: location.tabId
      })
  })

  function selectTab(select: () => void, reason: 'select' | 'focus' = 'select') {
    const previous = documents.groupStore.getActiveTab()?.id
    const origin = currentLocation()
    // Focus can follow an open that is still in progress.
    if (reason === 'select') {
      activationRequest++
      opening = null
    }
    select()
    startSession()
    const target = currentLocation()
    if (previous !== documents.groupStore.getActiveTab()?.id && target)
      navigation.record(origin, target)
  }

  /** Resolve a file and its location as one cancelable navigation gesture. */
  async function openFileLocation(
    path: string,
    line?: number,
    column?: number,
    current: () => boolean = () => true,
    {
      record = true,
      tabId,
      inTab = false
    }: { record?: boolean; tabId?: string; inTab?: boolean } = {}
  ): Promise<boolean> {
    const activation = captureOpenActivation(path)
    const origin = currentLocation()
    const isCurrent = () => activation() && current()
    if (!isCurrent()) return false
    const tab = tabId ? documents.groupStore.getTab(tabId) : undefined
    const group =
      tab && sameDocumentPath(tab.path, path)
        ? documents.groupStore.listGroups().find(group => group.tabIds.includes(tab.id))
        : undefined
    const mayFocus = claimFocus()
    const open = (openOptions: ExplorerOpenOptions) =>
      withFocusPolicy(openOptions, () => openExplorerFileResult(path, openOptions))
    let pending: Promise<string | null>
    if (tab && group) {
      ++activationRequest
      documents.setActiveTab(group.id, tab.id)
      pending = Promise.resolve(tab.id)
    } else if (inTab) {
      // A group has one text view per path. Give a same-file definition its own view.
      const source = documents.groupStore.getActiveTab()
      const same = source && sameDocumentPath(source.path, path)
      const groupId = documents.groupStore.getFocusedGroupId()
      const beside = same && documents.canCreateGroupBeside()
      pending = open({
        isCurrent,
        preview: false,
        forceText: true,
        beside: beside ? { groupId, side: 'after' } : undefined,
        targetGroupId:
          same && !beside
            ? documents.groupStore.listGroups().find(group => group.id !== groupId)?.id
            : undefined
      })
    } else pending = open({ isCurrent })
    const request = activationRequest
    try {
      const id = await pending
      await whenSettled()
      if (
        !id ||
        !isCurrent() ||
        request !== activationRequest ||
        documents.groupStore.getActiveTab()?.id !== id
      )
        return false
      const resolvedPath = documents.groupStore.getTab(id)?.path ?? path
      await editor()?.revealPath?.(
        resolvedPath,
        line,
        column,
        id,
        () => activation() && request === activationRequest
      )
      if (!isCurrent() || request !== activationRequest) return false
      // The place can be in the tab that is open already, which nothing has opened now.
      if (mayFocus()) editor()?.focusEditor?.()
      if (record)
        navigation.record(origin, {
          path: resolvedPath,
          line: line ?? 1,
          column: column ?? 1,
          tabId: id
        })
      return true
    } catch (cause) {
      if (isCurrent() && request === activationRequest) host.fail('Could not open file', cause)
      return false
    }
  }

  async function openDiagnostic(diagnostic: SalpDiagnostic) {
    if (diagnostic.path) await openFileLocation(diagnostic.path, diagnostic.line, diagnostic.column)
  }

  return {
    navigation,
    selectTab,
    preservesFocus,
    beginForegroundOpen,
    // Cold path metadata only: opening a large file picker never reads JSON source.
    fileEditorChoices: (path: string): FeatureTabEditorChoice[] =>
      ideContributions()
        .listFileOpeners()
        .filter(opener => opener.open && opener.supports({ path, fileType: bedrockFileType(path) }))
        .map(opener => ({
          id: opener.id,
          label: opener.label,
          icon: opener.icon,
          editorKinds: opener.editorKinds,
          ...(opener.matchesView
            ? {
                viewIds: documents
                  .tabs()
                  .filter(tab =>
                    opener.matchesView!(tab, { path, fileType: bedrockFileType(path) })
                  )
                  .map(tab => tab.id)
              }
            : {})
        })),
    openWith,
    /** A diff brings its content along, so it opens like a file that has been read. */
    openDiff: (input: Parameters<typeof documents.openDiff>[0]) =>
      admitRequestedEditor({}, () => documents.openDiff(input)),
    openExplorerFile,
    openExplorerFileInGroup: (
      path: string,
      groupId: string,
      isCurrent?: () => boolean,
      relatedPaths?: readonly string[],
      placement?: { activate?: boolean; editorType?: string }
    ) =>
      openExplorerFileResult(path, {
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
