import { isOperationRetired, OperationRetiredError } from '@salplabs/ide-core/workspace'
import { untrack } from '@solidjs/signals'
import type { SaveResult } from '~/files/documentWriter'
import type { ReversibleHistory } from '~/workbench/editor/history'
import type { KeptFiles } from './editorResourceTypes'
import type { ResourceLifecycle } from './resourceLifecycle'

/** `null` if the file doesn't exist, `undefined` if it couldn't be read. */
export type DiskRead<C> = C | null | undefined

/** What a kind of file supplies. `C` is how its contents are stored. */
type FileContents<C> = {
  readonly history: Pick<ReversibleHistory<unknown>, 'dirty' | 'markClean' | 'startSave' | 'reset'>
  /** Changes with every edit. */
  revision(): number
  equals(left: C, right: C): boolean
  /** The draft as a save writes it. Null if nothing is loaded. */
  encode(): C | null | Promise<C | null>
  /**
   * Replaces the draft. Calls `loaded` in the same turn, unless it fails or `isCurrent` is false by
   * then, and returns whether it did.
   */
  load(contents: C, isCurrent: () => boolean): Promise<boolean>
  /** Loads what was restored after a restart, so that undo leads back to `baseline` if it can. */
  restore(draft: C, baseline: DiskRead<C>): Promise<boolean>
  /** Gives up the draft of a file that was deleted. Returns what the project gets to see then. */
  clear(): C
  read(): Promise<DiskRead<C>>
  /** Like `read`, but also reverts the files that belong to this one. */
  revert?(kept?: KeptFiles): Promise<DiskRead<C>>
  write?(
    contents: C,
    authorizeWrite: (found: DiskRead<C>) => boolean,
    hasNewerEdits: () => boolean
  ): SaveResult<C>
  /** The file holds the draft, encoded as `contents`. */
  saved?(contents: C): void
  publishOverlay(contents: C, dirty: boolean): Promise<void>
  setError(message: string | null): void
  /** Shows the current state. */
  publish(): void
  /**
   * Whether the draft is the same as `disk`. Asked once for each revision and version of the file.
   * Leave it out if the same draft can be encoded in different ways.
   */
  isOnDisk?(disk: C): boolean
  /** Unsaved edits that the history doesn't have. */
  hasOtherEdits?(): boolean
  /** A reload was requested. */
  reloading?(): void
}

export type FileSync<C> = ReturnType<typeof createFileSync<C>>

/**
 * Keeps an open file and the file on disk together: what is on disk, saves, reloads, conflicts and
 * restored drafts. Text and binary files follow the same rules.
 */
export function createFileSync<C>(
  lifecycle: ResourceLifecycle,
  contents: FileContents<C>,
  initialDisk?: DiskRead<C>
) {
  const { history } = contents
  let disk = initialDisk
  /** Whether the disk still holds what it did when the history was last marked as saved. */
  let holdsSaved = true
  let compared: { revision: number; isSame: boolean } | undefined
  /** The last authorized write may have reached disk even if it failed. */
  let attempt: C | undefined
  // Compared by identity, so that resolving an old conflict doesn't affect a newer one.
  let conflict: { external: C | null } | null = null
  let isRecovered = false
  let isSaving = false
  let lastReload: object | undefined

  const isSame = (left: DiskRead<C>, right: DiskRead<C>) =>
    left === right || (left != null && right != null && contents.equals(left, right))

  function setDisk(next: DiskRead<C>, isSaved: boolean): void {
    disk = next
    holdsSaved = isSaved
    compared = undefined
  }

  function isOnDisk(): boolean {
    if (!contents.isOnDisk) return holdsSaved
    if (disk == null) return true
    const revision = contents.revision()
    if (compared?.revision !== revision) compared = { revision, isSame: contents.isOnDisk(disk) }
    return compared.isSame
  }

  /** Whether the draft has changes that aren't on disk. */
  function isChanged(): boolean {
    // Undo can return to what was saved after the file has changed, so ask about the disk as well.
    return untrack(() => isRecovered || history.dirty || !isOnDisk())
  }
  /** Also if the project doesn't know the draft, because telling it or saving has failed. */
  const isUnsaved = () => lifecycle.failed || isChanged()
  const hasEdits = () => isUnsaved() || Boolean(contents.hasOtherEdits?.())
  /** The first read has failed, or is still to come. */
  const isUnread = () => disk == null && contents.revision() === 0

  function enqueue<R>(operation: () => Promise<R>, rejected: R, edit = false): Promise<R> {
    return lifecycle.enqueue(
      async () => {
        try {
          return await operation()
        } finally {
          contents.publish()
        }
      },
      rejected,
      edit
    )
  }

  /** Starts a reload, which replaces those that still wait. Edits end it, too. */
  function startReload(): () => boolean {
    const reload = {}
    lastReload = reload
    contents.reloading?.()
    return () => lastReload === reload && !lifecycle.isDisposed()
  }
  function cancelReloads(): void {
    lastReload = undefined
  }

  /** The draft is what the disk holds now, and nothing of the old one is left. */
  function loaded(source: C | null): void {
    setDisk(source, true)
    attempt = undefined
    conflict = null
    isRecovered = false
    history.reset()
  }

  /** The disk holds the draft. */
  function markClean(source: DiskRead<C>): void {
    setDisk(source, true)
    attempt = undefined
    conflict = null
    isRecovered = false
    lifecycle.failed = false
    history.markClean()
    contents.publish()
  }

  /** The file has other contents than the draft is based on, or is gone. */
  function report(external: C | null): void {
    if (conflict) conflict.external = external
    else conflict = { external }
  }

  async function loadAndPublish(source: C, isCurrent: () => boolean): Promise<boolean> {
    if (!(await contents.load(source, isCurrent))) return false
    await contents.publishOverlay(source, false)
    return true
  }

  async function applyExternalUnqueued(
    external: C,
    isCurrent: () => boolean
  ): Promise<'applied' | 'conflict' | 'ignored'> {
    if (lifecycle.isDisposed() || !isCurrent()) return 'ignored'
    const revision = contents.revision()
    // The running save has written it. Undo can have made the draft look clean meanwhile.
    if (isSaving && !conflict && isSame(attempt, external)) {
      setDisk(external, false)
      return 'ignored'
    }
    // A late report of a failed write must also preserve an undo back to the saved revision.
    if (hasEdits() || isSame(attempt, external)) {
      let draft: C | null = null
      try {
        draft = await contents.encode()
      } catch {
        // A draft that can't be written is not what the file holds.
      }
      if (lifecycle.isDisposed() || !isCurrent()) return 'ignored'
      if (contents.revision() !== revision) return applyExternalUnqueued(external, isCurrent)
      if (isSame(draft, external)) {
        conflict = null
        // A running save could still replace the file with an older draft.
        if (lifecycle.pendingSave) setDisk(external, false)
        else {
          contents.saved?.(external)
          markClean(external)
          await contents.publishOverlay(external, false)
        }
        return 'ignored'
      }
      if (!conflict && isSame(disk, external)) return 'ignored'
      if (!conflict && isSame(attempt, external)) {
        // Undo may have cleared the overlay before we learned that the write succeeded.
        const needsDraft = !isChanged()
        setDisk(external, false)
        attempt = undefined
        if (needsDraft && draft !== null) await contents.publishOverlay(draft, true)
        return 'ignored'
      }
      report(external)
      return 'conflict'
    }
    if (isSame(disk, external)) {
      conflict = null
      return 'ignored'
    }
    if (await contents.load(external, isCurrent)) return 'applied'
    // An edit that was made meanwhile is in conflict with the new version.
    return contents.revision() !== revision && hasEdits()
      ? applyExternalUnqueued(external, isCurrent)
      : 'ignored'
  }

  /** Handles a new version of the file on disk. */
  function applyExternal(external: C, isCurrent: () => boolean = () => true) {
    return enqueue(() => applyExternalUnqueued(external, isCurrent), 'ignored' as const)
  }

  function observeExternal(external: C | null, expectedRevision?: number): boolean {
    if (
      !lifecycle.canAdmit() ||
      !conflict ||
      (expectedRevision !== undefined && contents.revision() !== expectedRevision)
    )
      return false
    conflict.external = external
    contents.publish()
    return true
  }

  function resolveConflict(useDisk: boolean, expectedRevision?: number): Promise<boolean> {
    const resolved = conflict
    if (!resolved || !lifecycle.canAdmit()) return Promise.resolve(false)
    // The decision was about a draft without these edits.
    if (expectedRevision !== undefined && lifecycle.pendingEdits) return Promise.resolve(false)
    const isLatest = startReload()
    const isCurrent = () =>
      isLatest() &&
      conflict === resolved &&
      (expectedRevision === undefined || contents.revision() === expectedRevision)
    const isSavePending = lifecycle.pendingSave
    const resolve = () =>
      enqueue(async () => {
        if (!isCurrent()) return false
        if (useDisk && isSavePending) {
          const current = await contents.read()
          if (current == null || !isCurrent()) return false
          resolved.external = current
        }
        if (useDisk && resolved.external !== null)
          return loadAndPublish(resolved.external, isCurrent)
        if (!useDisk) {
          // The user chose this baseline. Earlier attempts no longer authorize a replacement.
          attempt = undefined
          if (!isSame(disk, resolved.external)) setDisk(resolved.external, false)
        }
        conflict = null
        return true
      }, false)
    return useDisk ? lifecycle.enqueueSave(resolve, false) : resolve()
  }

  async function saveUnqueued(): Promise<boolean> {
    if (!lifecycle.isOpen() || lifecycle.isReadonly() || !contents.write) return false
    if (conflict || !hasEdits()) return false
    const revision = contents.revision()
    const hasNewerEdits = () => contents.revision() !== revision
    const draft = await contents.encode()
    if (draft === null || !lifecycle.isOpen() || hasNewerEdits()) return false
    const authorizeWrite = (found: DiskRead<C>): boolean => {
      if (lifecycle.isDisposed()) throw new OperationRetiredError('disposed')
      if (found === undefined || (found === null && disk != null)) return false
      // Saves run in order. This read settles the previous write before the next one starts.
      if (found !== null && !isSame(disk, found)) {
        if (!isSame(attempt, found) && !isSame(draft, found)) return false
        setDisk(found, false)
      }
      attempt = draft
      return true
    }
    const markSaved = history.startSave()
    isSaving = true
    contents.publish()
    try {
      const save = contents.write(draft, authorizeWrite, hasNewerEdits)
      const result = await save.onDisk
      if (lifecycle.isDisposed()) {
        if (result.kind === 'written') await save.published
        return false
      }
      if (result.kind === 'conflict') {
        report(result.disk)
        return false
      }
      // At once, because a file watcher can report the new contents right away.
      setDisk(draft, false)
      attempt = undefined
      contents.publish()
      await save.published
      if (!lifecycle.isOpen() || conflict) return false
      isRecovered = false
      markSaved()
      holdsSaved = isSame(disk, draft)
      // What was edited meanwhile is still unsaved.
      if (hasNewerEdits()) return false
      contents.saved?.(draft)
      markClean(draft)
      return true
    } catch (cause) {
      if (lifecycle.isDisposed() && isOperationRetired(cause)) return false
      throw cause
    } finally {
      isSaving = false
      if (!lifecycle.isDisposed()) contents.publish()
    }
  }

  /** Saves the draft, unless `isCurrent` is false once all accepted edits are in it. */
  function save(isCurrent: () => boolean = () => true): Promise<boolean> {
    return lifecycle.enqueueSave(async () => {
      await lifecycle.flushMutations()
      return isCurrent() ? saveUnqueued() : false
    }, false)
  }

  async function reloadUnqueued(isCurrent: () => boolean, kept?: KeptFiles): Promise<boolean> {
    if (!lifecycle.isOpen() || !isCurrent()) return false
    const source = await (contents.revert ?? contents.read)(kept)
    if (source === undefined || !isCurrent()) return false
    if (source !== null) {
      // Nothing was announced yet that the project would have to take back.
      return isUnread() ? contents.load(source, isCurrent) : loadAndPublish(source, isCurrent)
    }
    if (isUnread()) {
      setDisk(null, true)
      contents.setError(null)
      return true
    }
    // The draft of a file that was deleted since is all that is left of it.
    if (disk != null && !kept) return false
    const cleared = contents.clear()
    loaded(null)
    contents.setError(null)
    await contents.publishOverlay(cleared, false)
    return true
  }

  /**
   * Drops the edits and shows the file as it is on disk. With `kept`, it is about to close, and also
   * drops the edits of a deleted file.
   */
  function reload(kept?: KeptFiles): Promise<boolean> {
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    const isCurrent = startReload()
    const read = () => enqueue(() => reloadUnqueued(isCurrent, kept), false)
    // A read-only file can be read again, too. The queue of the saves would refuse it.
    return isUnread() ? read() : lifecycle.enqueueSave(read, false)
  }

  /** Any other `external` than `baseline` is a conflict, and so is a file that couldn't be read. */
  function restoreDraft(draft: C, baseline: DiskRead<C>, external: DiskRead<C>): Promise<boolean> {
    if (lifecycle.canAdmit()) startReload()
    return enqueue(
      async () => {
        if (!lifecycle.isOpen() || !(await contents.restore(draft, baseline))) return false
        if (lifecycle.isDisposed()) return false
        setDisk(baseline, false)
        isRecovered = true
        const isKnown = baseline !== undefined && isSame(baseline, external)
        conflict = isKnown ? null : { external: external ?? null }
        contents.publish()
        await contents.publishOverlay(draft, true)
        return true
      },
      false,
      true
    )
  }

  /** The first read found no file. */
  function missing(): void {
    if (disk === undefined) setDisk(null, true)
    else if (disk !== null && isRecovered) report(null)
  }

  /** Lets go of the contents once the file is closed. */
  function release(): void {
    setDisk(undefined, true)
    attempt = undefined
    conflict = null
  }

  return {
    /** What is known to be on disk. The draft can already have newer edits. */
    get disk() {
      return disk
    },
    get conflict(): { readonly external: C | null } | null {
      return conflict
    },
    get isRecovered() {
      return isRecovered
    },
    get isSaving() {
      return isSaving
    },
    // An in-flight save can replace the baseline even after Undo returns to it.
    needsOverlay: () => isSaving || isChanged(),
    isUnsaved,
    loaded,
    markClean,
    report,
    missing,
    cancelReloads,
    applyExternal,
    observeExternal,
    resolveConflict,
    save,
    reload,
    restoreDraft,
    release
  }
}
