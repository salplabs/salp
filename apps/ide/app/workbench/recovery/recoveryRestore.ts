import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type { IdeDocuments } from '~/files/useIdeDocuments'
import { onDisk } from '~/files/notFound'
import type { AnyEditorResource } from '~/workbench/resources/editorResources'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import { needsFile, restoredTab, tabForDraft } from '~/workbench/tabs/editorTabRecovery'
import { groupsWith } from '~/workbench/tabs/ideGroups'
import { isSourceDocumentTab, type IdeTab } from '~/workbench/tabs/ideTabs'
import { isBinary, isExternalPath } from './recoveryCapture'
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

/** Loads the code of these tabs. If that fails, the pane of the tab says so. */
const loadEditors = (tabs: readonly IdeTab[]) =>
  Promise.allSettled(tabs.map(tab => editorCatalog().ensure(tab.kind)))

const bytesOf = (bytes: ArrayLike<number>) => new Uint8Array(bytes)

/**
 * Brings stored work back into the editors. Nothing is written into the project. Every step stops
 * when the restore isn't current any more.
 */
export function createRecoveryRestore(options: RestoreOptions) {
  const { documents, project, isCurrent, draftsNow } = options
  const { tabHost, groupStore, resources } = documents
  const readText = (path: string) => onDisk(() => project.fs.readText(path))

  /** Whether there is a file or a draft of it. */
  async function exists(path: string): Promise<boolean> {
    if (draftsNow().some(draft => draft.kind === 'binary' && draft.path === path)) return true
    // It fails if the file cannot be read right now.
    return project.fs.exists(path).catch(() => true)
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
    const restored = work.tabs.flatMap(stored => {
      const tab = restoredTab(stored)
      if (!tab || missing.has(tab.path)) return []
      if (isSourceDocumentTab(tab) && !documents.getResource(tab.path)) return []
      return tabHost.sourcePaths(tab).some(isExternalPath) ? [] : [tab]
    })
    const canShow = await Promise.all(
      restored.map(async tab => !needsFile(tab) || (await exists(tab.path)))
    )
    if (!isCurrent()) return []
    const tabs = restored.filter((_, index) => canShow[index])
    // The layout waits for the editors that it shows, so that none of them arrives late.
    const shown = new Set(groupsWith(work.groups, tabs).map(group => group.activeTabId))
    await loadEditors(tabs.filter(tab => shown.has(tab.id)))
    if (!isCurrent()) return []

    const replaced = groupStore.listTabs()
    documents.tabState.seed(withLeftPlaces(options.projectKey, work.viewStates))
    groupStore.restoreLayout(work.groups, tabs, work.focusedGroupId, work.tabGroups)
    for (const tab of tabs) options.restoredTabs.add(tab)
    // So that a hidden tab shows at once later.
    void loadEditors(tabs)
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
        continue
      }
      documents.openEditorTab(tab, undefined, { preserveViewIdentity: true })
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
    const candidate = tabForDraft(draft)
    if (!candidate) return undefined
    await editorCatalog().ensure(candidate.kind)
    if (!isCurrent()) return undefined
    const { tab } = documents.openEditorTab(candidate, undefined, { preserveViewIdentity: true })
    options.restoredTabs.add(tab)
    tabHost.acquire(tab)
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
    await resource.load(disk)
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
    async acquireOwners(tabs: readonly IdeTab[], failed: (cause: unknown) => void): Promise<void> {
      const needed = new Set(
        draftsNow()
          .filter(draft => draft.kind !== 'text')
          .map(draft => draft.path)
      )
      const owners = tabs.filter(tab => tabHost.sourcePaths(tab).some(path => needed.has(path)))
      await Promise.all(
        owners.map(async tab => {
          try {
            await editorCatalog().ensure(tab.kind)
            if (isCurrent() && groupStore.getTab(tab.id) === tab) tabHost.acquire(tab)
          } catch (cause) {
            failed(cause)
          }
        })
      )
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
