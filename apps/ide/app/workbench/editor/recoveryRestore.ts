import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import { isNotFound, onDisk } from '~/utils/notFound'
import type { AnyEditorResource } from '../resources/editorResources'
import type { EditorTabRecoveryContext, SerializedEditorTab } from './editorTabRecovery'
import type { IdeTab } from './ideTabs'
import { isBinary, isDraftPath, isExternalPath } from './recoveryCapture'
import { withLeftPlaces } from './reloadPlaces'
import { sameRecoveryBytes, type RecoveredWork, type RecoveryDraft } from './workspaceRecovery'

type Draft<Kind extends RecoveryDraft['kind']> = Extract<RecoveryDraft, { kind: Kind }>

type RestoreOptions = {
  documents: IdeDocuments
  project: OpenedProject
  projectKey: string
  /** False once another project or another restore took over. */
  isCurrent(): boolean
  /** The drafts that are in no editor yet, the newest first. */
  draftsNow(): RecoveryDraft[]
  publishBinary(path: string, bytes: Uint8Array, dirty: boolean): unknown
  /** The tabs that recovery opened in this window. Another restore replaces them. */
  restoredTabs: WeakSet<IdeTab>
}

const bytesOf = (bytes: ArrayLike<number>) => new Uint8Array(bytes)

/**
 * Brings stored work back into the editors. Nothing is written into the project. Every step stops
 * when the restore isn't current any more.
 */
export function createRecoveryRestore(options: RestoreOptions) {
  const { documents, project, isCurrent, draftsNow } = options
  const { tabHost, groupStore, resources } = documents
  const readText = (path: string) => onDisk(() => project.fs.readText(path))

  const tabContext: EditorTabRecoveryContext = {
    projectPath: project.locationKey,
    isCurrent,
    keepsUnreadTabs: true,
    async readBytes(path) {
      if (!isDraftPath(path)) return null
      try {
        return bytesOf(await project.fs.readBytes(path))
      } catch (cause) {
        // A missing asset can still retain its saved tab and view state.
        const draft = draftsNow().find(draft => draft.kind === 'binary' && draft.path === path)
        if (draft?.kind === 'binary') return bytesOf(draft.bytes)
        if (isNotFound(cause)) return null
        throw cause
      }
    }
  }

  /** Opens the text files, with their drafts. Returns the files that are gone. */
  async function restoreTexts(
    work: RecoveredWork,
    restored: (draft: RecoveryDraft) => void
  ): Promise<ReadonlySet<string>> {
    const texts = draftsNow().filter(draft => draft.kind === 'text')
    const withDraft = new Set(texts.map(draft => draft.path))
    // Start all reads together, and use them in order.
    const files = new Map(
      [...new Set([...work.documents, ...withDraft])].map(path => [path, readText(path)])
    )
    const missing = new Set<string>()
    for (const path of work.documents) {
      const disk = await files.get(path)
      if (!isCurrent()) return missing
      if (disk === null && !withDraft.has(path)) missing.add(path)
      // Unlike a missing file, one that cannot be read right now keeps its tab.
      else
        documents.openInBackground({
          path,
          content: disk ?? (withDraft.has(path) ? '' : undefined),
          dirty: false
        })
    }
    for (const draft of texts) {
      const disk = await files.get(draft.path)
      if (!isCurrent()) return missing
      if (await replayText(draft, disk)) restored(draft)
    }
    return missing
  }

  /** Replaces the layout with the stored one. The tabs that the user opened meanwhile stay. */
  async function restoreTabs(
    work: RecoveredWork,
    missing: ReadonlySet<string>
  ): Promise<readonly IdeTab[]> {
    const descriptors = work.tabs.flatMap((stored): SerializedEditorTab[] => {
      const { path } = stored
      if (typeof path === 'string' && missing.has(path)) return []
      if (!stored.sourceDocument) return [stored]
      return isDraftPath(path) && documents.getResource(path) ? [stored] : []
    })
    // Tab restores are independent disk and module loads: start them together and adopt in stored
    // order.
    const results = await Promise.allSettled(
      descriptors.map(descriptor => tabHost.restoreTab(descriptor, tabContext))
    )
    const revived = results.flatMap(result =>
      result.status === 'fulfilled' && result.value ? [result.value] : []
    )
    const failure = results.find(result => result.status === 'rejected')
    if (failure || !isCurrent()) {
      for (const tab of revived) tabHost.releaseRecoveryTab(tab)
      if (failure) throw failure.reason
      return []
    }
    const isInProject = (tab: IdeTab) =>
      tabHost.sourcePaths(tab).every(path => !isExternalPath(path))
    const tabs = revived.filter(isInProject)
    for (const tab of revived) if (!isInProject(tab)) tabHost.releaseRecoveryTab(tab)

    const replaced = groupStore.listTabs().filter(tab => !tabs.includes(tab))
    let isAdopted = false
    try {
      documents.tabState.seed(withLeftPlaces(options.projectKey, work.viewStates))
      groupStore.restoreLayout(work.groups, tabs, work.focusedGroupId, work.tabGroups)
      isAdopted = true
    } finally {
      if (!isAdopted) for (const tab of tabs) tabHost.releaseRecoveryTab(tab)
    }
    for (const tab of replaced) if (options.restoredTabs.has(tab)) tabHost.releaseRecoveryTab(tab)
    for (const tab of tabs) options.restoredTabs.add(tab)
    reopenTabs(replaced.filter(tab => !options.restoredTabs.has(tab)))
    return tabs
  }

  /**
   * Re-open tabs the user opened while the saved layout loaded, after it: they are
   * the latest intent, so the last one ends up focused. A restored tab for the same
   * view wins over its duplicate, in any group: pathless tabs (agent threads, Create
   * Feature) carry an empty path that the focused-group path match never finds.
   */
  function reopenTabs(opened: readonly IdeTab[]): void {
    for (const tab of opened) {
      const identity = tabHost.identity(tab)
      const duplicate = groupStore
        .listGroups()
        .flatMap(group => group.tabIds.map(id => ({ group, tab: groupStore.getTab(id) })))
        .find(entry => entry.tab && entry.tab !== tab && tabHost.identity(entry.tab) === identity)
      if (duplicate?.tab) {
        groupStore.setActive(duplicate.group.id, duplicate.tab.id)
        tabHost.releaseRecoveryTab(tab)
        continue
      }
      // `openEditorTab` releases the previews it replaces.
      const result = documents.openEditorTab(
        tab as IdeTab & { path: string },
        existing => tabHost.identity(existing) === identity,
        { preserveViewIdentity: true }
      )
      if (result.tab !== tab) tabHost.releaseRecoveryTab(tab)
    }
  }

  /** The file of a draft in an editor, which opens if none has it. */
  async function ownerOf<T extends AnyEditorResource>(
    draft: RecoveryDraft,
    accepts: (resource: AnyEditorResource) => resource is T
  ): Promise<T | undefined> {
    const find = () => resources.forPath(draft.path).find(accepts)
    const owner = find()
    if (owner) return owner
    const candidate = await tabHost.openDraft(draft, tabContext)
    if (!candidate) return undefined
    if (!isCurrent()) {
      tabHost.releaseRecoveryTab(candidate)
      return undefined
    }
    let isAdopted = false
    try {
      const { tab } = documents.openEditorTab(
        candidate,
        tab => tabHost.identity(tab) === tabHost.identity(candidate)
      )
      isAdopted = tab === candidate
      options.restoredTabs.add(tab)
      tabHost.acquire(tab)
    } finally {
      if (!isAdopted) tabHost.releaseRecoveryTab(candidate)
    }
    return find()
  }

  async function replayText(
    draft: Draft<'text'>,
    disk: string | null | undefined
  ): Promise<boolean> {
    documents.openInBackground({ path: draft.path, content: disk ?? '', dirty: false })
    const resource = documents.getResource(draft.path)
    if (!resource) return false
    const { dirty, source } = resource.snapshot()
    if (dirty && source !== draft.source) return false
    if (disk !== draft.source) return resource.restoreDraft(draft.source, draft.baseline, disk)
    await resource.load(disk, true)
    return true
  }

  async function replayBinary(draft: Draft<'binary'>): Promise<boolean> {
    const disk = await onDisk(async () => bytesOf(await project.fs.readBytes(draft.path)))
    if (!isCurrent()) return false
    const bytes = bytesOf(draft.bytes)
    if (sameRecoveryBytes(bytes, disk ?? null)) return true
    const resource = await ownerOf(draft, isBinary)
    if (!resource) return false
    await resource.flush()
    if (!isCurrent() || resource.dirty.value) return false
    const baseline = draft.baseline && bytesOf(draft.baseline)
    if (!(await resource.restoreDraft(bytes, baseline, disk)) || !isCurrent()) return false
    await options.publishBinary(draft.path, bytes, true)
    return true
  }

  async function replaySession(draft: Draft<'session'>): Promise<boolean> {
    const resource = await ownerOf(draft, acceptsSession)
    if (!resource || !isCurrent() || resource.dirty.value) return false
    return resource.restoreSessionDraft(draft.value)
  }

  return {
    restoreTexts,
    restoreTabs,
    /** Opens the sessions of hidden tabs that a draft needs. All others stay closed. */
    acquireOwners(tabs: readonly IdeTab[], failed: (cause: unknown) => void): void {
      const needed = new Set(
        draftsNow()
          .filter(draft => draft.kind !== 'text')
          .map(draft => draft.path)
      )
      for (const tab of tabs) {
        if (!tabHost.sourcePaths(tab).some(path => needed.has(path))) continue
        try {
          tabHost.acquire(tab)
        } catch (cause) {
          failed(cause)
        }
      }
    },
    /** Puts a draft into its editor. False if it has to stay stored. */
    async replay(draft: RecoveryDraft): Promise<boolean> {
      if (draft.kind === 'binary') return replayBinary(draft)
      if (draft.kind === 'session') return replaySession(draft)
      const disk = await readText(draft.path)
      return isCurrent() && replayText(draft, disk)
    }
  }
}

type SessionOwner = AnyEditorResource & Required<Pick<AnyEditorResource, 'restoreSessionDraft'>>
const acceptsSession = (resource: AnyEditorResource): resource is SessionOwner =>
  resource.restoreSessionDraft !== undefined
