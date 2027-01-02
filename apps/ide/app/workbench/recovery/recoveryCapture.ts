import { sameBytes } from '~/shared/sameBytes'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import { hasUnsavedResourceChangesNow, revisionNow } from '@salplabs/ide-core/workspace'
import { onDisk } from '~/files/notFound'
import type {
  AnyEditorResource,
  BinaryResource,
  DocumentResource
} from '~/workbench/resources/editorResources'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { isRecoveryPath, type SerializedEditorTab } from '~/workbench/tabs/editorTabRecovery'
import { isSourceDocumentTab } from '~/workbench/tabs/editorTabs'
import { storableSource } from '~/workbench/editor/sourceText'
import type { SerializedTabState } from '~/workbench/tabs/tabState'
import {
  type CapturedDraft,
  type DraftId,
  type RecoveredWork,
  type RecoveryChange,
  type RecoveryDraft,
  type RecoveryLayout
} from './workspaceRecovery'

/** Files opened without a project can only be read in this session, so nothing of them is stored. */
export const isExternalPath = (path: unknown): boolean =>
  typeof path === 'string' &&
  path
    .replaceAll('\\', '/')
    .split('/')
    .find(part => part && part !== '.') === '__opened__'
export const isDraftPath = (path: unknown): path is string =>
  isRecoveryPath(path) && !isExternalPath(path)

export const isDocument = (resource: AnyEditorResource): resource is DocumentResource =>
  resource.kind === 'document' && 'source' in resource && 'observedDisk' in resource
export const isBinary = (resource: AnyEditorResource): resource is BinaryResource<unknown> =>
  resource.kind === 'binary' && 'captureDraft' in resource && 'restoreDraft' in resource

/** A layout without the tabs that `keeps` refuses. */
export function filterLayout<T extends RecoveryLayout>(
  layout: T,
  keeps: (tab: SerializedEditorTab) => boolean
): T {
  const tabs = layout.tabs.filter(keeps)
  const ids = new Set(tabs.map(tab => tab.id))
  const keep = (tabIds: readonly string[]) => tabIds.filter(id => ids.has(id))
  return {
    ...layout,
    tabs,
    documents: layout.documents.filter(isDraftPath),
    groups: layout.groups.map(group => {
      const tabIds = keep(group.tabIds)
      const isActiveKept = group.activeTabId && ids.has(group.activeTabId)
      return {
        ...group,
        tabIds,
        activeTabId: isActiveKept ? group.activeTabId : (tabIds[0] ?? null)
      }
    }),
    tabGroups: layout.tabGroups.map(group => ({
      ...group,
      tabIds: keep(group.tabIds),
      recentTabIds: keep(group.recentTabIds)
    }))
  }
}

function captureLayout({ groupStore, tabGroups, tabHost }: WorkspaceDocuments): RecoveryLayout {
  const texts = groupStore.listTabs().filter(isSourceDocumentTab)
  const layout: RecoveryLayout = {
    groups: groupStore.listGroups(),
    tabGroups: tabGroups.snapshot(),
    focusedGroupId: groupStore.getFocusedGroupId(),
    tabs: groupStore
      .listTabs()
      .filter(
        tab =>
          tabHost.editors.tabs.isRestorable(tab) && tabHost.sourcePaths(tab).every(isProjectPath)
      )
      .map(tab => ({ ...tab })),
    documents: [...new Set(texts.map(tab => tab.path))]
  }
  return filterLayout(layout, () => true)
}
const isProjectPath = (path: string) => !isExternalPath(path)

async function captureDrafts(resource: AnyEditorResource): Promise<CapturedDraft[]> {
  const paths = (resource.sourcePaths ?? []).filter(isDraftPath)
  if (resource.captureSessionDraft) {
    const session = paths.length ? await resource.captureSessionDraft() : null
    return session ? [{ kind: 'session', path: paths[0]!, ...session }] : []
  }
  if (isDocument(resource)) {
    const source = storableSource(resource.snapshot())
    return paths.map(path => ({ kind: 'text', path, source, baseline: resource.diskBaseline() }))
  }
  if (!isBinary(resource)) return []
  const files = paths.filter(path => !/\.jsonc?$/i.test(path))
  if (!files.length) return []
  const bytes = await resource.captureDraft()
  // Bytes never read from disk are an unknown baseline, not a missing file.
  const baseline = resource.observedDisk() ?? undefined
  return files.map(path => ({ kind: 'binary', path, bytes, baseline }))
}

type Overlay = { bytes: Uint8Array; baseline: Uint8Array | null | undefined }
/** `version` is what the drafts of `paths` depend on. */
type Captured = { version: readonly unknown[]; paths: readonly string[] }
/** What is stored once a checkpoint succeeded. */
type Stored = {
  resources: ReadonlyMap<AnyEditorResource, Captured>
  overlays: ReadonlyMap<string, Overlay>
  drafts: ReadonlySet<DraftId>
  viewStates: ReadonlyMap<string, string>
  layout: string
}
type Checkpoint = {
  change: RecoveryChange
  isComplete: boolean
  isEmpty: boolean
  stored: Stored
}

const NOTHING: Stored = {
  resources: new Map(),
  overlays: new Map(),
  drafts: new Set(),
  viewStates: new Map(),
  layout: ''
}

/** Finds out what differs from the last checkpoint. Only unsaved files that changed are encoded. */
export class RecoveryCapture {
  private stored: Stored | null = null
  /** Changes that the user gave up, until their file changes again. */
  private discarded: {
    edits: DiscardedEdits
    /** The contents of files that no editor has open. */
    overlays: ReadonlyMap<string, Uint8Array>
  } | null = null

  constructor(
    private readonly documents: WorkspaceDocuments,
    private readonly fs: Pick<OpenedProject['fs'], 'readBytes'>
  ) {}

  /** Everything that a complete checkpoint has, in one piece. */
  static contentsOf({ change }: Checkpoint): RecoveredWork {
    return {
      ...change.layout!,
      viewStates: Object.fromEntries(change.viewStates) as RecoveredWork['viewStates'],
      drafts: [...change.drafts.values()] as RecoveryDraft[]
    }
  }

  /** The stored copy is gone, so the next checkpoint has everything. */
  reset(): void {
    this.stored = null
  }

  /** Call it when the checkpoint is stored. If that failed, the next one has its changes too. */
  commit(checkpoint: Checkpoint): void {
    this.stored = checkpoint.stored
  }

  /** `retained` are drafts that could not be opened. They stay until the user discards them. */
  async capture(
    retained: ReadonlyMap<number, RecoveryDraft>,
    isCurrent: () => boolean
  ): Promise<Checkpoint | null> {
    const before = this.stored ?? NOTHING
    const drafts = new Map<DraftId, CapturedDraft | 'stored'>()
    for (const [id, draft] of retained) drafts.set(id, before.drafts.has(id) ? 'stored' : draft)

    const resources = await Promise.all(
      this.unsavedNow()
        .filter(resource => !this.discarded?.edits.includes(resource))
        .map(resource => this.captureFile(resource))
    )
    if (!isCurrent()) return null
    for (const [, captured, changed] of resources)
      for (const path of captured.paths)
        drafts.set(path, changed?.find(draft => draft.path === path) ?? 'stored')

    const overlays = await Promise.all(
      this.documents.controller.sources
        .capture(path => isDraftPath(path) && !drafts.has(path))
        // Undo makes the file clean before its encoder removes the old overlay.
        .filter(({ path }) => !this.documents.resources.forPath(path).some(isBinary))
        .filter(({ path, bytes }) => !this.isDiscarded(path, bytes))
        .map(({ path, bytes }) => this.captureOverlay(path, bytes))
    )
    if (!isCurrent()) return null
    for (const [path, overlay] of overlays) {
      const isStored = before.overlays.get(path) === overlay
      drafts.set(path, isStored ? 'stored' : { kind: 'binary', path, ...overlay })
    }

    const layout = captureLayout(this.documents)
    const layoutText = JSON.stringify(layout)
    const states = this.documents.tabState.snapshot()
    const viewStates = new Map<string, string>()
    for (const { id } of layout.tabs as { id: string }[])
      if (states[id]) viewStates.set(id, JSON.stringify(states[id]))

    const change: RecoveryChange = {
      ...(layoutText === before.layout ? {} : { layout: JSON.parse(layoutText) as RecoveryLayout }),
      viewStates: new Map<string, SerializedTabState | null>([
        ...removed(before.viewStates, viewStates),
        ...[...viewStates]
          .filter(([id, text]) => before.viewStates.get(id) !== text)
          .map(([id, text]) => [id, JSON.parse(text) as SerializedTabState] as const)
      ]),
      drafts: new Map<DraftId, CapturedDraft | null>([
        ...removed(before.drafts, drafts),
        ...[...drafts].filter((entry): entry is [DraftId, CapturedDraft] => entry[1] !== 'stored')
      ])
    }
    return {
      change,
      isComplete: this.stored === null,
      isEmpty: !change.layout && !change.viewStates.size && !change.drafts.size,
      stored: {
        resources: new Map(resources.map(([resource, captured]) => [resource, captured])),
        overlays: new Map(overlays),
        drafts: new Set(drafts.keys()),
        viewStates,
        layout: layoutText
      }
    }
  }

  /** Leaves out `edits` and the files that no editor has open until they change again. */
  discard(edits: DiscardedEdits): void {
    const overlays = this.documents.controller.sources.capture(isDraftPath)
    this.discarded = { edits, overlays: new Map(overlays.map(({ path, bytes }) => [path, bytes])) }
  }

  /** The user stays, so the discarded changes are stored again. */
  resumeDiscarded(): void {
    this.discarded = null
  }

  private isDiscarded(path: string, bytes: Uint8Array): boolean {
    if (!this.discarded) return false
    const { edits, overlays } = this.discarded
    const previous = overlays.get(path)
    return (
      (previous && sameBytes(previous, bytes)) ||
      this.documents.resources.forPath(path).some(resource => edits.includes(resource))
    )
  }

  private unsavedNow(): AnyEditorResource[] {
    return this.documents.resources.list().filter(hasUnsavedResourceChangesNow)
  }

  /** The third item is missing if the stored drafts are still right. */
  private async captureFile(
    resource: AnyEditorResource
  ): Promise<readonly [AnyEditorResource, Captured, CapturedDraft[]?]> {
    const version: unknown[] = [revisionNow(resource), ...(resource.sourcePaths ?? [])]
    // A save or the choice in a conflict can change only the version on disk that a draft is based on.
    if (isDocument(resource)) version.push(resource.diskBaseline())
    else if (isBinary(resource)) version.push(resource.observedDisk())
    const known = this.stored?.resources.get(resource)
    if (
      known?.version.length === version.length &&
      known.version.every((item, index) => item === version[index])
    )
      return [resource, known]
    // The version is older than the drafts if the file changes meanwhile, so the next checkpoint
    // reads it again.
    const drafts = await captureDrafts(resource)
    return [resource, { version, paths: drafts.map(draft => draft.path) }, drafts]
  }

  /** The bytes of a file that no editor has open any more, for example after an import. */
  private async captureOverlay(
    path: string,
    bytes: Uint8Array
  ): Promise<readonly [string, Overlay]> {
    const known = this.stored?.overlays.get(path)
    if (!known) {
      const readBytes = async () => new Uint8Array(await this.fs.readBytes(path))
      return [path, { bytes, baseline: await onDisk(readBytes) }]
    }
    return [path, sameBytes(known.bytes, bytes) ? known : { ...known, bytes }]
  }
}

/** The entries that are gone. */
function removed<K>(
  before: ReadonlyMap<K, unknown> | ReadonlySet<K>,
  now: ReadonlyMap<K, unknown>
): [K, null][] {
  return [...before.keys()].filter(id => !now.has(id)).map(id => [id, null])
}
