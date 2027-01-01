import { ReportedSaveError } from '~/utils/reportSave'
import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import { whenSettled } from '~/runtime/settled'
import {
  Context,
  createEffect,
  createMemo,
  createSignal,
  getContext,
  getOwner,
  onCleanup,
  onSettled,
  setContext
} from '@solidjs/signals'
import { untrack } from '@solidjs/signals'
import { bindProjectEditorServices } from './projectEditorServices'
import { useWorkbenchEditorActivation } from './useWorkbenchEditorActivation'

import { IdeDocumentsKey } from './ideInjectionKeys'
import type { IdeDocuments as IdeDocumentsApi } from '~/composables/useIdeDocuments'
import type { LanguageServerConnection, OpenedProject } from '@salplabs/ide-runtime/protocol'
import { getAssetDocumentBytes } from '~/shared/preview/assetStore'
import type { DocumentResource, ProjectResourceServices } from '../resources/editorResources'
import { hasUnsavedResourceChanges } from '@salplabs/ide-core/workspace'
import { useIdeWorkspace } from './useIdeWorkspace'
import { normalizeDocumentPath, sameDocumentPath } from './documentIdentity'
import { isSourceDocumentTab, type IdeTab } from './ideTabs'
import { TabGroupsKey } from './tabGroups'
import type { IdeLanguageClient } from '../lsp/ideLanguageClient'
import { isFormattableDocumentPath } from '../lsp/documentPathKinds'
import { formatOnSaveEnabled } from './formatOnSave'
import { useHorizontalSplitSizes } from '../panels/useHorizontalSplitSizes'
import { MAX_EDITOR_GROUPS } from './ideGroups'
import { bindEditorDropTarget, installFileDropMonitor, type TabSplitDropHandlers } from './dnd'
import type { HistoryController } from './history'
import type { TabHost } from './tabHost'
import { configureIdeFeatureEditors } from '~/workbench/editor/ideComposition'
import type { EditorPaneEvent, EditorPaneHandle, SourcePosition } from './editorRegistry'
import type { FooterHint } from '../panels/footerHints'
import { flushResourceWork, hasPendingResourceWork } from '../resources/resourcePendingWork'
import type { EditorTabCommand } from './tabCommands'

type WorkspaceApi = ReturnType<typeof useIdeWorkspace>

export type SalpEditorWorkspaceInput = {
  readonly: boolean
  /** Optional externally owned workspace store (IDE shell). */
  documents: WorkspaceApi | null
  /** Connected LSP client for the active project. */
  lspClient: IdeLanguageClient | null
  lspConnection: LanguageServerConnection | null
  /** Map a project-relative path to a stable file URI. */
  toFileUri: ((path: string) => string) | null
  fontSize: number
  tabSize: number
  /** Spaces per level in the project's files; null for tabs. */
  indentSpaces?: number | null
  /** Independent save-format policies for supported text documents. */
  formatOnSaveJson: boolean
  formatOnSaveJsonc: boolean
  formatOnSaveMcfunction: boolean
  formatOnSaveScript: boolean
  resolveFileIcon: ((path: string) => { icon: string; color?: string }) | null
  /** Explicit project source/subscription port, independent of feature contexts. */
  projectResourceServices?: ProjectResourceServices | null
  /** Canonical project-selection events revoke/rebind services before another command. */
  subscribeProjectChange?: (
    listener: (previous: OpenedProject | null, next: OpenedProject | null) => void
  ) => () => void
  /** Definition-owned contexts made available to session factories. */
  editorContexts: Record<string, unknown> | null
  parseJsonc?: ProjectResourceServices['parseJsonc']
  /** Awaitable persistence boundary used by host-owned resource saves. */
  saveText: NonNullable<ProjectResourceServices['saveText']>
  saveBytes: NonNullable<ProjectResourceServices['saveBytes']>
  publishOverlay?: ProjectResourceServices['publishOverlay']
  publishBinaryOverlay?: ProjectResourceServices['publishBinaryOverlay']
  /** Project reads used when a session is explicitly discarded. */
  readExternalText?: ProjectResourceServices['readExternalText']
  readExternalBytes?: ProjectResourceServices['readExternalBytes']
  parseMcstructure?: ProjectResourceServices['parseMcstructure']
  assembleJigsawPreview?: ProjectResourceServices['assembleJigsawPreview']
  openMcstructureSession?: ProjectResourceServices['openMcstructureSession']
  /** Project file listing used by panes that scan pack documents. */
  listProjectFiles?: () => Promise<string[]> | string[]
  /** Web project folder handle for runtimes backed by File System Access. */
  webProjectRoot?: () =>
    | Promise<FileSystemDirectoryHandle | null>
    | FileSystemDirectoryHandle
    | null
}
export type SalpEditorWorkspaceEmits = {
  'request-close': [
    payload: {
      id: string
      path: string
      dirty: boolean
      documentId: string
    }
  ]
  'request-close-many': [
    payload: Array<{
      id: string
      path: string
      dirty: boolean
      documentId: string
    }>
  ]
  'update:cursor': [payload: { line: number; column: number }]
  'open-path': [
    payload: {
      path: string
      preview?: boolean
      beside?: { groupId: string; side: 'before' | 'after' }
      targetGroupId?: string
    }
  ]
  'reveal-path': [path: string]
  'open-source': [path: string, position?: SourcePosition]
  'open-with': [request: Omit<Extract<EditorPaneEvent, { type: 'open-with' }>, 'type'>]
  'footer-hints-change': [hints: FooterHint[]]
}
export function useSalpEditorWorkspace(
  props: SalpEditorWorkspaceInput,
  emit: <K extends keyof SalpEditorWorkspaceEmits>(
    event: K,
    ...args: SalpEditorWorkspaceEmits[K]
  ) => void
) {
  const injected = (
    getOwner() ? (getContext(IdeDocumentsKey as Context<IdeDocumentsApi | null>) ?? null) : null
  ) as WorkspaceApi | null
  const fallbackDocuments = useIdeWorkspace([])
  let docs: WorkspaceApi = props.documents ?? injected ?? fallbackDocuments
  const [boundDocuments, setBoundDocuments] = createSignal(docs)
  setContext(
    TabGroupsKey,
    createMemo(() => (props.documents ?? injected ?? fallbackDocuments).tabGroups)
  )
  type GroupExpose = {
    openTabMenu?: () => boolean
    canOpenTabMenu?: () => boolean
    runTabCommand?: (command: EditorTabCommand) => boolean
    canRunTabCommand?: (command: EditorTabCommand) => boolean
    flush?: () => void | Promise<void>
    hasPendingEdits?: () => boolean
    getActionGroups?: () => import('./editorActions').EditorActionGroup[]
    runEditorAction?: (id: string) => boolean
    canRunEditorAction?: (id: string) => boolean
    canUndo?: () => boolean
    canRedo?: () => boolean
    selectAll?: () => void
    getHistoryController?: () => HistoryController
    getFooterHints?: () => FooterHint[]
    getEditor: () => EditorPaneHandle | null
  }

  function createProjectPorts(owner: WorkspaceApi) {
    const captured = { ...props }
    const controller = owner.controller
    const activation = controller.captureOperation()
    const authoredProject = captured.projectResourceServices?.authoredProject
    if (authoredProject) controller.bindAuthoredProject(authoredProject)
    const operation = controller.captureOperation(
      () => docs === owner && (!authoredProject || controller.ownsAuthoredProject(authoredProject))
    )
    const ports = {
      importExternalFile: (path: string) =>
        captured.projectResourceServices?.importExternalFile?.(path) ??
        Promise.reject(new Error('File import is unavailable')),
      authoredProject,
      lspClient: captured.lspClient,
      getContext: (key: string) => props.editorContexts?.[key] ?? null,
      listFiles: () => captured.listProjectFiles?.() ?? owner.files().map(file => file.path),
      webProjectRoot: () => captured.webProjectRoot?.() ?? null,
      subscribeBytes: (path: string, listener: (bytes: Uint8Array) => void) =>
        captured.projectResourceServices?.subscribeBytes?.(path, listener) ?? (() => undefined),
      subscribeProjectChanges: (listener: (path: string) => void) =>
        captured.projectResourceServices?.subscribeProjectChanges?.(listener) ?? (() => undefined),
      previewEdit: captured.projectResourceServices?.previewEdit,
      publishOverlay: (path: string, source: DraftSource, dirty: boolean) => {
        return publishSourceOverlay(owner, captured.publishOverlay, { path, source, dirty })
      },
      publishBinaryOverlay: (path: string, bytes: Uint8Array, dirty: boolean) =>
        captured.publishBinaryOverlay?.(path, bytes, dirty),
      saveText: async (path: string, source: string) => {
        const saved = await captured.saveText(path, source)
        if (saved === false) throw new ReportedSaveError(`Could not save ${path}.`)
      },
      saveBytes: async (path: string, bytes: Uint8Array) => {
        const saved = await captured.saveBytes(path, bytes)
        if (saved === false) throw new ReportedSaveError(`Could not save ${path}.`)
      },
      createText: async (path: string, source: string) => {
        const context = captured.projectResourceServices
        if (!context?.createText) throw new Error(`Creating files is not available for ${path}.`)
        await context.createText(path, source)
      },
      createBytes: async (path: string, bytes: Uint8Array) => {
        const context = captured.projectResourceServices
        if (!context?.createBytes) throw new Error(`Creating files is not available for ${path}.`)
        await context.createBytes(path, bytes)
      },
      formatText: async (path: string, source: string) =>
        (await captured.projectResourceServices?.formatText?.(path, source)) ?? source,
      deleteFile: async (path: string) => {
        const context = captured.projectResourceServices
        if (!context?.deleteFile) throw new Error(`Deleting is not available for ${path}.`)
        await context.deleteFile(path)
      },
      readText: async (path: string) => {
        const live = await owner.readResourceSource(path)
        if (live !== undefined) return live
        const context = captured.projectResourceServices
        if (context?.readText) return context.readText(path)
        throw new Error(`Text lookup is not available for ${path}.`)
      },
      readBytes: async (path: string) => {
        const live = getAssetDocumentBytes(owner.controller.sources, path)
        if (live) return live
        const context = captured.projectResourceServices
        if (context?.readBytes) return context.readBytes(path)
        throw new Error(`Byte lookup is not available for ${path}.`)
      },
      readExternalText: async (path: string) => {
        if (captured.readExternalText) return captured.readExternalText(path)
        const context = captured.projectResourceServices
        if (context?.readText) return context.readText(path)
        throw new Error(`Text lookup is not available for ${path}.`)
      },
      readExternalBytes: async (path: string) => {
        if (captured.readExternalBytes) return captured.readExternalBytes(path)
        return ports.readBytes(path)
      },
      parseMcstructure: captured.parseMcstructure,
      assembleJigsawPreview: captured.assembleJigsawPreview,
      openMcstructureSession: captured.openMcstructureSession,
      parseJsonc: async (source: string) => {
        if (captured.parseJsonc) return captured.parseJsonc(source)
        const context = captured.projectResourceServices
        if (context?.parseJsonc) return context.parseJsonc(source)
        return JSON.parse(source)
      },
      parseTextureSet: async (source: string) => {
        const context = captured.projectResourceServices
        if (context?.parseTextureSet) return context.parseTextureSet(source)
        return JSON.parse(source)
      },
      get assetStore() {
        return captured.projectResourceServices?.assetStore
      }
    }

    return {
      ports,
      controller,
      activation,
      resourceContext: captured.projectResourceServices,
      ownsProject: operation.isCurrent
    }
  }
  let servicePorts = createProjectPorts(docs)
  let serviceOwner = bindProjectEditorServices(servicePorts.ports, servicePorts.ownsProject)
  let editorServices = serviceOwner.services

  // The language service is created after a project is opened. Keep the
  // definition-owned services object live so a tree tab mounted before LSP
  // startup can still acquire the shared headless document owner.
  createEffect(
    () => props.lspClient,
    client => {
      editorServices.lspClient = client
    },
    { defer: true }
  )
  docs.configureDocuments(editorServices)
  const tabHost = createSignal<TabHost>(docs.tabHost)
  let editorRegistration = configureIdeFeatureEditors(tabHost[0]())
  tabHost[0]().configureServices(editorServices)

  // Read through the current binding so these views follow workspace store replacements.
  const fileRead = createMemo(() => boundDocuments().files())
  const groupRead = createMemo(() => boundDocuments().groups())
  const tabRead = createMemo(() => boundDocuments().tabs())
  const focusedGroupRead = createMemo(() => boundDocuments().focusedGroupId())
  // Transitional read-only output ports serve the unconverted group presentation.
  // Canonical document/activation commands own their state and admission separately.
  const files = createMemo(fileRead)
  const groups = createMemo(groupRead)
  const tabs = createMemo(tabRead)
  const focusedGroupId = createMemo(focusedGroupRead)

  const synchronizeActivation = useWorkbenchEditorActivation({
    documents: () => props.documents ?? injected ?? fallbackDocuments,
    subscribeProjectChange: props.subscribeProjectChange,
    suspend: () => serviceOwner.rebind(null),
    synchronize() {
      const replacement = props.documents ?? injected ?? fallbackDocuments
      if (
        docs === replacement &&
        servicePorts.controller === replacement.controller &&
        servicePorts.activation.isCurrent() &&
        servicePorts.resourceContext === props.projectResourceServices
      )
        return
      const replacingHost = replacement.tabHost !== tabHost[0]()
      const nextRegistration = replacingHost
        ? configureIdeFeatureEditors(replacement.tabHost)
        : editorRegistration
      const retiringRegistration = editorRegistration
      const nextPorts = createProjectPorts(replacement)
      const controller = servicePorts.controller
      const nextProject = props.projectResourceServices?.authoredProject
      const sameActivation =
        docs === replacement &&
        servicePorts.controller === nextPorts.controller &&
        servicePorts.activation.isCurrent()
      const retainingAuthoredProject =
        sameActivation &&
        controller.authoredProject &&
        (props.projectResourceServices === null ||
          (nextProject && controller.ownsAuthoredProject(nextProject)))
      docs = replacement
      setBoundDocuments(replacement)
      if (retainingAuthoredProject) {
        // Keep the facade captured by retained resources. Newer services of the
        // open project let running requests finish; a suspension retires them.
        serviceOwner.rebind(
          props.projectResourceServices === null ? null : nextPorts.ports,
          nextPorts.ownsProject
        )
        if (nextProject) servicePorts = nextPorts
      } else {
        serviceOwner.revoke()
        servicePorts = nextPorts
        serviceOwner = bindProjectEditorServices(servicePorts.ports, servicePorts.ownsProject)
        editorServices = serviceOwner.services
      }
      // Retained canonical documents already hold the stable facade. Reparsing
      // during its suspended interval would manufacture a temporary source error.
      if (!retainingAuthoredProject) docs.configureDocuments(editorServices)
      tabHost[1](() => replacement.tabHost)
      editorRegistration = nextRegistration
      tabHost[0]().configureServices(editorServices)
      if (replacingHost) void retiringRegistration.close()
    }
  })
  // Presentation-provided service changes reconcile normally; canonical clear
  // and project-selection commands use the explicit event path above. Not deferred:
  // after a switch the project can arrive between this mount and the first run.
  createEffect(
    () => [props.documents, props.projectResourceServices] as const,
    () => {
      synchronizeActivation()
    }
  )

  // The runtime session fills these imperative group handles. Keep them non-reactive.
  const groupRefs: Array<GroupExpose | null> = []

  const paneCountRead = createMemo(() => groupRead().length)
  const paneCount = createMemo(paneCountRead)
  const splits = useHorizontalSplitSizes({
    storageKey: 'salp-ide-editor-split-widths',
    paneCount,
    minPercent: 15
  })
  const splitSizeStyle = createMemo(() => splits.sizeStyle())

  /** Open documents by path. Every publication lists them again; few change which there are. */
  const documentIds = createMemo(
    (): ReadonlyMap<string, string> =>
      new Map(files().map(file => [normalizeDocumentPath(file.path), file.id])),
    {
      equals: (before, next) =>
        before.size === next.size && [...next].every(([path, id]) => before.get(path) === id)
    }
  )

  function canSplitGroup(groupId: string): boolean {
    void groups()
    if (groups().length >= MAX_EDITOR_GROUPS) {
      return false
    }
    const group = groups().find(entry => entry.id === groupId)
    return !!group && docs.tabGroups.visibleTabs(groupId).length >= 2
  }

  function otherGroupsFor(groupId: string) {
    return groups()
      .map((group, index) => ({
        id: group.id,
        label: `Group ${index + 1}`
      }))
      .filter(group => group.id !== groupId)
  }

  function focusedGroupIndex() {
    // Capability projections track native focus; commands target the admitted
    // pane even when that publication has not settled yet.
    void focusedGroupId()
    const current = docs.groupStore.getFocusedGroupId()
    return groups().findIndex(group => group.id === current)
  }

  function focusedEditor() {
    const index = focusedGroupIndex()
    return groupRefs[index]?.getEditor?.() ?? null
  }

  /** UI effects release caches after canonical commands have changed membership. */
  const fileMembership = () => fileRead().map(file => file.path)
  let previousFiles = fileMembership()
  createEffect(
    () => ({ files: fileMembership(), toFileUri: props.toFileUri, client: props.lspClient }),
    ({ files: next, toFileUri, client }) => {
      const previous = previousFiles
      previousFiles = next
      // By path: a renamed file keeps its id, but its old path is gone.
      const nextPaths = new Set(next)
      for (const path of previous) {
        if (!nextPaths.has(path) && toFileUri) untrack(() => client?.dropFile(toFileUri(path)))
      }
    }
  )
  let previousTabs = tabRead().map(tab => tab.id)
  createEffect(
    () => ({ ids: tabRead().map(tab => tab.id), host: tabHost[0]() }),
    ({ ids: next, host }) => {
      const previous = previousTabs
      previousTabs = next
      const nextIds = new Set(next)
      for (const id of previous) {
        if (!nextIds.has(id)) untrack(() => host.release(id))
      }
    }
  )

  /** Canonical selection/host admission, revoked in the same command as departure. */
  function isCurrentTab(
    groupId: string,
    tab: IdeTab,
    expectedHost: TabHost = docs.tabHost
  ): boolean {
    return (
      docs.tabHost === expectedHost &&
      docs.groupStore.getTab(tab.id) === tab &&
      docs.groupStore.getActiveTab(groupId) === tab
    )
  }
  /** Whether a tab is open in a group, whether or not it shows. */
  function isOpenTab(groupId: string, tab: IdeTab, expectedHost: TabHost): boolean {
    return (
      docs.tabHost === expectedHost &&
      docs.groupStore.getTab(tab.id) === tab &&
      !!docs.groupStore.getGroup(groupId)?.tabIds.includes(tab.id)
    )
  }

  function isSaving(documentId: string) {
    return docs.isSaving(documentId)
  }

  function onGroupFocus(groupId: string) {
    if (docs.groupStore.getFocusedGroupId() === groupId) {
      return
    }
    docs.focusGroup(groupId)
    void whenSettled(() => {
      const index = groups().findIndex(group => group.id === groupId)
      emit('footer-hints-change', groupRefs[index]?.getFooterHints?.() ?? [])
    })
  }

  function onGroupFooterHintsChange(groupId: string, hints: FooterHint[]) {
    if (groupId === docs.groupStore.getFocusedGroupId()) {
      emit('footer-hints-change', hints)
    }
  }

  function onSelectTab(groupId: string, tabId: string) {
    docs.setActiveTab(groupId, tabId)
  }

  function onPinTab(tabId: string) {
    docs.pinTab(tabId)
  }

  function onUnpinTab(tabId: string) {
    docs.unpinTab(tabId)
  }

  function featureClosePayloads(tabIds: readonly string[]) {
    const ids = new Set(tabIds.flatMap(id => docs.tabGroups.closeTabIds(id)))
    return [...ids].flatMap(id => {
      const tab = docs.groupStore.getTab(id)
      return tab
        ? [
            {
              id,
              path: 'path' in tab ? tab.path : '',
              dirty: tabHost[0]().isDirty(id),
              documentId: isSourceDocumentTab(tab) ? tab.documentId : ''
            }
          ]
        : []
    })
  }

  function onRequestClose(payload: {
    tabId: string
    path: string
    dirty: boolean
    documentId: string
  }) {
    const members = featureClosePayloads([payload.tabId])
    if (members.length > 1) emit('request-close-many', members)
    else if (members[0]) emit('request-close', members[0])
  }

  function onRequestCloseMany(
    payload: Array<{ tabId: string; path: string; dirty: boolean; documentId: string }>
  ) {
    emit('request-close-many', featureClosePayloads(payload.map(entry => entry.tabId)))
  }

  async function publishSourceOverlay(
    owner: WorkspaceApi,
    publish: ProjectResourceServices['publishOverlay'],
    payload: { path: string; source: DraftSource; dirty?: boolean }
  ) {
    const file = owner.getByPath(payload.path)
    if (file) {
      owner.pin(file.id)
    } else {
      // Visual editors can originate from a model tab without an open text tab.
      // Materialize the source as a shared document so Save/Save All and
      // Build overlays use the same path and document resource as the code editor.
      const overlayDirty = payload.dirty ?? true
      owner.openInBackground({
        path: payload.path,
        content: payload.source.toString(),
        dirty: overlayDirty,
        preview: false
      })
    }
    await publish?.(payload.path, payload.source, payload.dirty ?? true)
  }

  function onCursor(payload: { line: number; column: number }, groupId: string) {
    if (groupId === docs.groupStore.getFocusedGroupId()) {
      emit('update:cursor', payload)
    }
  }

  const unsavedPaths = (documents: readonly DocumentResource<unknown>[]) => [
    ...new Set(documents.flatMap(document => document.sourcePaths ?? []))
  ]

  function formatPolicyFor(path: string): boolean {
    return formatOnSaveEnabled(path, {
      json: props.formatOnSaveJson,
      jsonc: props.formatOnSaveJsonc,
      mcfunction: props.formatOnSaveMcfunction,
      script: props.formatOnSaveScript
    })
  }

  /**
   * Format a file no text editor holds, such as one a studio edits. It adds no
   * undo step, so undo in the studio still steps over whole edits.
   */
  async function formatResource(path: string): Promise<boolean> {
    const format = props.projectResourceServices?.formatText
    if (!format) return false
    return (
      docs
        .getResource(path)
        ?.transform(source => format(path, source), { amend: true })
        .catch(() => false) ?? false
    )
  }

  /** Whether a file is formatted on save: as set, and always once a studio wrote it out anew. */
  function formatsOnSave(path: string): boolean {
    if (!isFormattableDocumentPath(path)) return false
    const resource = docs.getResource(path)
    return (
      formatPolicyFor(path) ||
      !!resource?.transactionEntries('undo').some(({ rewrites }) => rewrites.has(resource))
    )
  }

  async function formatForSave(path: string): Promise<boolean> {
    if (!formatsOnSave(path)) return false

    try {
      const { lspClient: client, indentSpaces } = props
      const resource = docs.getResource(path)
      const uri = props.toFileUri?.(path)
      const file = uri ? client?.documents.get(uri) : undefined
      // The server knows the text of open files already, and answers with an edit
      // that editors show and undo like any other.
      if (client && file && file.document === resource?.document)
        return await client.format(file, {
          tabSize: indentSpaces ?? props.tabSize,
          insertSpaces: indentSpaces != null
        })
      return await formatResource(path)
    } catch {
      // Formatting is best-effort and must never prevent the save itself.
      return false
    }
  }

  async function saveActiveWithoutFormatting() {
    await saveActive({ format: false })
  }

  async function saveActive(options: { format?: boolean } = {}) {
    const activeTab = docs.groupStore.getActiveTab(docs.groupStore.getFocusedGroupId())
    await groupRefs[focusedGroupIndex()]?.flush?.()
    const initialFile = isSourceDocumentTab(activeTab) ? docs.getByPath(activeTab.path) : null
    if (activeTab && options.format !== false) {
      // A studio settles its own edits before its files show them.
      if (!initialFile) await flushTab(activeTab.id)
      const paths = unsavedPaths(tabHost[0]().unsavedDocuments(activeTab.id))
      if (initialFile) await formatForSave(initialFile.path)
      // Even one a text editor shows too: its own format would add an undo step.
      for (const path of paths)
        if (!sameDocumentPath(path, initialFile?.path ?? '') && formatsOnSave(path))
          await formatResource(path)
    }
    if (activeTab && (await tabHost[0]().save(activeTab.id))) return
    const file = initialFile ? docs.getByPath(initialFile.path) : null
    if (!file || !docs.isDirty(file)) {
      return
    }
    const resource = docs.getResource(file.path)
    if (resource) await docs.resources.save([resource])
  }

  /** Reverts the tab that is active now, even if another one is shown by the time it runs. */
  function captureRevert(): (() => Promise<void>) | null {
    const tab = docs.groupStore.getActiveTab(docs.groupStore.getFocusedGroupId())
    if (!tab) return null
    /** The pane that shows the tab, once it has followed the last switch. */
    const pane = async () => {
      await whenSettled()
      return groupRefs[groups().findIndex(group => group.activeTabId === tab.id)]
    }
    return () =>
      docs.controller.discardDirty({
        async revert() {
          await (await pane())?.flush?.()
          const editor = (await pane())?.getEditor?.()
          if (editor?.revert) await editor.revert()
          else await tabHost[0]().revert(tab.id)
        }
      })
  }

  function canRevertActive(): boolean {
    void focusedGroupId()
    const activeTab = docs.groupStore.getActiveTab(docs.groupStore.getFocusedGroupId())
    return activeTab ? tabHost[0]().isDirty(activeTab.id) : false
  }

  async function saveAll() {
    await docs.saveAll(async () => {
      for (const group of groupRefs) await group?.flush?.()
      await docs.controller.flush()
      const unsaved = docs.resources
        .list()
        .filter(
          (resource): resource is DocumentResource<unknown> =>
            resource.kind === 'document' && hasUnsavedResourceChanges(resource)
        )
      for (const path of unsavedPaths(unsaved)) await formatForSave(path)
    })
  }

  async function closeFile(tabId: string) {
    const tab = docs.tabs().find(entry => entry.id === tabId) ?? docs.groupStore.getTab(tabId)
    // Invalidate volatile editor sessions while the pane is still mounted. This
    // prevents a panel unmount hook from recreating a session just cleared by
    // useIdeWorkspace.closeTab().
    if (tab) {
      const ownerIndex = groups().findIndex(group => group.tabIds.includes(tab.id))
      const owner = groups()[ownerIndex]
      if (owner?.activeTabId === tab.id) {
        const editor = groupRefs[ownerIndex]?.getEditor?.()
        editor?.beforeClose?.()
      }
    }
    const result = docs.closeTab(tabId)
    if (tab) await tabHost[0]().close(tab.id)
    if (result?.documentOrphaned && isSourceDocumentTab(result.tab) && props.toFileUri) {
      props.lspClient?.dropFile(props.toFileUri(result.tab.path))
    }
  }

  function focusEditor() {
    focusedEditor()?.focusEditor?.()
  }

  function canFormat() {
    return focusedEditor()?.canFormat?.() ?? false
  }

  function format(scope: 'auto' | 'document' = 'auto') {
    return focusedEditor()?.format?.(scope) ?? Promise.resolve(false)
  }

  function canRunClipboardAction(action: 'copySelection' | 'cutSelection' | 'pasteClipboard') {
    const capability =
      action === 'copySelection'
        ? 'canCopySelection'
        : action === 'cutSelection'
          ? 'canCutSelection'
          : 'canPasteClipboard'
    const editor = focusedEditor()
    const canRun = editor?.[capability]
    return typeof canRun === 'function' ? canRun() : false
  }

  function runClipboardAction(action: 'copySelection' | 'cutSelection' | 'pasteClipboard') {
    return focusedEditor()?.[action]?.()
  }

  async function revealPath(
    path: string,
    line?: number,
    column?: number,
    tabId?: string,
    isCurrent?: () => boolean
  ) {
    if (isCurrent?.() === false) return
    const tab = tabId ? docs.groupStore.getTab(tabId) : undefined
    const group =
      tab && sameDocumentPath(tab.path, path)
        ? docs.groupStore.listGroups().find(group => group.tabIds.includes(tab.id))
        : undefined
    const found = group && tab ? { group, tab } : docs.groupStore.findTabByPath(path)
    if (found) {
      docs.setActiveTab(found.group.id, found.tab.id)
    } else {
      const sourceOwner = docs.groupStore.findSourceOwner(path)
      if (sourceOwner) {
        docs.setActiveTab(sourceOwner.group.id, sourceOwner.tab.id)
      } else {
        const file = docs.getByPath(path)
        if (file) {
          docs.setActive(file.id)
        }
      }
    }
    const owner = docs
    const target = docs.groupStore.getActiveTab()
    const ownsReveal = () =>
      !!target &&
      docs === owner &&
      docs.groupStore.getActiveTab() === target &&
      isCurrent?.() !== false
    await whenSettled()
    if (ownsReveal()) focusedEditor()?.revealPosition?.(line, column, ownsReveal)
  }

  async function flushTab(tabId: string): Promise<void> {
    // A tab switch may have scheduled the old pane's unmount for this tick.
    // Let its close hook submit accepted edits before checking resource dirtiness.
    await whenSettled()
    const index = groups().findIndex(group => group.tabIds.includes(tabId))
    const owner = index >= 0 ? groups()[index] : undefined
    const failures: unknown[] = []
    if (owner?.activeTabId === tabId) {
      try {
        await groupRefs[index]?.flush?.()
      } catch (error) {
        failures.push(error)
      }
    }
    const session = tabHost[0]().get(tabId)
    const settled = await Promise.allSettled((session?.resources ?? []).map(flushResourceWork))
    for (const result of settled) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not flush tab edits')
  }

  function hasPendingEdits(): boolean {
    return (
      groupRefs.some(group => group?.hasPendingEdits?.()) ||
      tabHost[0]().resources.list().some(hasPendingResourceWork)
    )
  }

  async function saveTab(tabId: string) {
    await flushTab(tabId)
    return tabHost[0]().save(tabId)
  }

  async function discardTab(tabId: string) {
    let discarded = false
    await docs.controller.discardDirty({
      async revert() {
        discarded = await tabHost[0]().discard(tabId)
      }
    })
    return discarded
  }

  async function saveTabs(tabIds: readonly string[]) {
    for (const id of tabIds) await flushTab(id)
    return tabHost[0]().saveTabs(tabIds)
  }

  async function discardTabs(tabIds: readonly string[]) {
    let discarded = false
    await docs.controller.discardDirty({
      async revert() {
        discarded = await tabHost[0]().discardTabs(tabIds)
      }
    })
    return discarded
  }

  function selectAll() {
    const group = groupRefs[focusedGroupIndex()]
    group?.selectAll?.()
  }

  function onSplitRight(groupId?: string) {
    if (groupId && groupId !== docs.groupStore.getFocusedGroupId()) {
      docs.focusGroup(groupId)
    }
    docs.splitRight()
  }

  function onGroupTab(payload: { tabId: string; targetTabId: string }) {
    docs.tabGroups.merge(payload.tabId, payload.targetTabId)
  }

  function onMoveTab(payload: {
    tabId: string
    toGroupId: string
    index?: number
    targetTabGroupId?: string | null
  }) {
    docs.moveTab(payload.tabId, payload.toGroupId, payload.index, payload.targetTabGroupId)
  }

  function onSplitTab(payload: { tabId: string; side: 'before' | 'after' }, groupId: string) {
    docs.splitTabBeside(payload.tabId, groupId, payload.side)
  }

  function onOpenPath(
    groupId: string,
    payload: { path: string; preview?: boolean; targetGroupId?: string }
  ) {
    if (docs.groupStore.getFocusedGroupId() !== groupId) {
      docs.focusGroup(groupId)
    }
    emit('open-path', {
      path: payload.path,
      preview: payload.preview ?? false,
      ...(payload.targetGroupId ? { targetGroupId: payload.targetGroupId } : {})
    })
  }

  function setGroupRef(index: number, el: unknown) {
    groupRefs[index] = (el as GroupExpose | null) ?? null
    // Drop trailing holes when groups shrink.
    if (el == null && index === groupRefs.length - 1) {
      while (groupRefs.length > 0 && groupRefs[groupRefs.length - 1] == null) {
        groupRefs.pop()
      }
    }
  }

  let uninstallSplitMonitor: (() => void) | null = null
  onSettled(() => {
    if (typeof document === 'undefined') return
    const handlers: TabSplitDropHandlers = {
      canSplitBeside: (tabId, groupId) => docs.canSplitTabBeside(tabId, groupId),
      splitBeside: (tabId, groupId, side) => {
        docs.splitTabBeside(tabId, groupId, side)
      },
      moveTabInGroup: (tabId, groupId) => {
        docs.moveTab(tabId, groupId)
      },
      canOpenExplorerBeside: groupId => {
        if (!docs.canCreateGroupBeside()) {
          return false
        }
        const group = groups().find(entry => entry.id === groupId)
        return !!group && group.tabIds.length > 0
      },
      openExplorerBeside: (path, groupId, side) => {
        emit('open-path', {
          path,
          preview: false,
          beside: { groupId, side }
        })
      },
      openExplorerInGroup: (path, groupId) => {
        if (docs.groupStore.getFocusedGroupId() !== groupId) {
          docs.focusGroup(groupId)
        }
        emit('open-path', { path, preview: false, targetGroupId: groupId })
      }
    }
    const unbind = bindEditorDropTarget(document.documentElement, handlers)
    const uninstall = installFileDropMonitor(handlers)
    uninstallSplitMonitor = () => {
      unbind()
      uninstall()
    }
  })
  onCleanup(() => {
    uninstallSplitMonitor?.()
    uninstallSplitMonitor = null
  })
  onCleanup(() => {
    serviceOwner.revoke()
    return editorRegistration.close()
  })

  const __exposed = {
    openTabMenu: () => groupRefs[focusedGroupIndex()]?.openTabMenu?.() ?? false,
    canOpenTabMenu: () => groupRefs[focusedGroupIndex()]?.canOpenTabMenu?.() ?? false,
    runTabCommand: (command: EditorTabCommand) =>
      groupRefs[focusedGroupIndex()]?.runTabCommand?.(command) ?? false,
    canRunTabCommand: (command: EditorTabCommand) =>
      groupRefs[focusedGroupIndex()]?.canRunTabCommand?.(command) ?? false,
    closeFile,
    formatForSave,
    saveTab,
    captureRevert,
    canRevertActive,
    discardTab,
    saveActive,
    saveActiveWithoutFormatting,
    saveAll,
    canFormat,
    format,
    canCopySelection: () => canRunClipboardAction('copySelection'),
    canCutSelection: () => canRunClipboardAction('cutSelection'),
    canPasteClipboard: () => canRunClipboardAction('pasteClipboard'),
    copySelection: () => runClipboardAction('copySelection'),
    cutSelection: () => runClipboardAction('cutSelection'),
    pasteClipboard: () => runClipboardAction('pasteClipboard'),
    flushTab,
    saveTabs,
    discardTabs,
    dirtyCloseFiles: (tabIds: readonly string[]) => tabHost[0]().dirtyCloseFiles(tabIds),
    hasPendingEdits,
    isTabDirty: (tabId: string) => tabHost[0]().isDirty(tabId),
    hasExclusiveDirtyResources: (tabId: string) => tabHost[0]().hasExclusiveDirtyResources(tabId),
    focusEditor,
    revealPath,
    getActionGroups: () => {
      const group = groupRefs[focusedGroupIndex()]
      return group?.getActionGroups?.() ?? []
    },
    runEditorAction: (id: string) => {
      const group = groupRefs[focusedGroupIndex()]
      return group?.runEditorAction?.(id) ?? false
    },
    canRunEditorAction: (id: string) => {
      const group = groupRefs[focusedGroupIndex()]
      return group?.canRunEditorAction?.(id) ?? false
    },
    canUndo: () => {
      const group = groupRefs[focusedGroupIndex()]
      return group?.canUndo?.() ?? false
    },
    canRedo: () => {
      const group = groupRefs[focusedGroupIndex()]
      return group?.canRedo?.() ?? false
    },
    selectAll,
    getHistoryController: () => {
      const group = groupRefs[focusedGroupIndex()]
      return group?.getHistoryController?.()
    },
    getFooterHints: () => {
      const group = groupRefs[focusedGroupIndex()]
      return group?.getFooterHints?.() ?? []
    }
  }

  return {
    __exposed,
    /** External hosts admit a service/store replacement through this command. */
    configureActivation: synchronizeActivation,
    parseSourceJsonc: (source: string) => editorServices.parseJsonc!(source),
    tabHost,
    groups,
    tabs,
    focusedGroupId,
    splits,
    splitSizeStyle,
    documentIds,
    canSplitGroup,
    isCurrentTab,
    isOpenTab,
    currentTabs: () => docs.groupStore.listTabs(),
    currentGroup: (id: string) => docs.groupStore.getGroup(id),
    currentFocusedGroupId: () => docs.groupStore.getFocusedGroupId(),
    otherGroupsFor,
    isSaving,
    onGroupFocus,
    onGroupFooterHintsChange,
    onSelectTab,
    onPinTab,
    onUnpinTab,
    onRequestClose,
    onRequestCloseMany,
    onCursor,
    onSplitRight,
    onGroupTab,
    onMoveTab,
    onSplitTab,
    onOpenPath,
    setGroupRef,
    canSplitTab: (tabId: string, groupId: string) =>
      (props.documents ?? injected ?? fallbackDocuments).canSplitTabBeside(tabId, groupId)
  }
}

export type SalpEditorWorkspaceView = ReturnType<typeof useSalpEditorWorkspace>
