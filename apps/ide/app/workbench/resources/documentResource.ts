import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import {
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  until
} from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import { DocumentHistory } from '~/workbench/editor/documentHistory'
import { readSource, type SourceText } from '~/workbench/editor/sourceText'
import { createDocumentEdits } from './documentEdits'
import { DocumentText, type ChangesOf } from './documentText'
import { validJsonSource } from './parsedValue'
import { createFileSync } from './fileSync'
import type {
  DocumentResource,
  DocumentResourceOptions,
  ProjectDocumentResourceOptions,
  DocumentSnapshot
} from './editorResourceTypes'
import { createResourceLifecycle } from './resourceLifecycle'
import { isReadonlyResourcePath } from './resourceAccess'
import { resourcePort } from './resourcePort'
import { createTypingPause } from './typingPause'
import { isNotFound } from '~/files/notFound'
import { isJsonDocumentPath } from '~/language/client/documentPathKinds'

/** Everything around the editor learns about its edits after the frame that shows them. */
const PUBLISH_DELAY_MS = 16

async function loadLineChanges(): Promise<ChangesOf> {
  const { changesBetween } = await import('@salplabs/pegea/extensions/diff/lines')
  return (text, next) => changesBetween(text, text.create(next))
}

/** The document of a project file. `EditorResourceRegistry.acquireDocument` is what opens one. */
export function createProjectDocumentResource(
  options: ProjectDocumentResourceOptions
): DocumentResource {
  const { isReadonly = false, ...start } = options
  /** A missing file is an answer. Without one, nobody can tell. */
  const read = async (path: string) => {
    try {
      return await options.services.readExternalText(path)
    } catch (cause) {
      if (isNotFound(cause)) return null
      throw cause
    }
  }
  const resource: DocumentResource = createDocumentResource({
    ...start,
    readonly: () =>
      isReadonly || (options.file.readonly ?? isReadonlyResourcePath(options.file.path)),
    initialRead: options.initialSource === undefined ? () => read(options.file.path) : undefined,
    revert: () => read(options.file.path),
    onOverlay: ({ source, dirty }, isCurrent) => {
      if (isCurrent && !isCurrent()) return
      // Update the preview again, because the edit may have waited in the queue for several frames.
      options.services.previewEdit(options.file.path, resource)
      return options.services.publishOverlay(options.file.path, source, dirty)
    },
    save: text => options.services.saveText(resource, text)
  })
  resource.subscribeEdits?.(() => options.services.previewEdit(options.file.path, resource))
  return resource
}

/**
 * The authoritative editable source resource. Parsing, conflict handling,
 * history, overlays, and persistence all live behind this one contract.
 */
export function createDocumentResource(options: DocumentResourceOptions): DocumentResource {
  const lifetime = createLifetime()
  try {
    return lifetime.run(() => createOwnedDocumentResource(options, lifetime.dispose))
  } catch (error) {
    lifetime.dispose()
    throw error
  }
}

function createOwnedDocumentResource(
  options: DocumentResourceOptions,
  disposeOwner: () => void
): DocumentResource {
  const owner = getOwner()!
  const { file: openFile } = options
  const isReadonly = () => options.readonly?.() === true
  const history = new DocumentHistory(
    {
      get document() {
        return text.document
      },
      source: () => text.source,
      createTransaction: () => edits.createTransaction(),
      moveTransaction: direction => void edits.move(direction).catch(() => undefined),
      write: (ending, apply) => text.write(ending, apply),
      moved: selection => {
        edits.movedByEditor(selection)
        followEditor()
      }
    },
    {
      limit: options.historyLimit ?? 100,
      track: () => {
        followed()
      },
      // Menus follow this, and must not be built again for every key.
      trackMoves: () => {
        moves()
      }
    }
  )
  const text = new DocumentText(options.initialSource ?? '', history, {
    canEdit: () => !isReadonly() && lifecycle.isOpen() && !lifecycle.reserved,
    edited: followEditor
  })
  const { document, parsed } = text
  let editError: string | null = null
  // Whoever shows the text before it was read has to know that it is not empty.
  let isLoading = !!options.initialRead
  let initialReadTail: Promise<void> | null = null
  const editListeners = new Set<() => void>()
  const notifyEdit = () => {
    for (const listener of [...editListeners]) listener()
  }
  const typing = createTypingPause({
    publishOverlay: () => publishOverlay(text.source, file.isChanged()),
    parse: parseText
  })
  const lifecycle = createResourceLifecycle({
    readonly: options.readonly,
    setError: show,
    onStateChange: () => publish(),
    onEditAdmission: notifyEdit,
    pending: () => typing.waiting ?? initialReadTail,
    flushPending: typing.flush,
    dispose() {
      editListeners.clear()
      isLoading = false
      clearTimeout(publishTimer)
      typing.dispose()
      disposeOwner()
    }
  })
  const file = createFileSync<string>(
    lifecycle,
    {
      history,
      revision: () => text.revision,
      equals: (left, right) => left === right,
      encode: () => text.source.toString(),
      load: loadText,
      async restore(source, baseline) {
        if (!(await loadText(baseline ?? '')) || lifecycle.isDisposed()) return false
        edits.write(source, {})
        return text.source.toString() === source
      },
      clear() {
        text.replace('')
        parsed.refresh()
        return ''
      },
      read: async () => options.revert?.(),
      write: options.save,
      publishOverlay,
      setError: show,
      publish,
      isOnDisk: disk => text.source.toString() === disk,
      reloading: () => edits.reloading()
    },
    options.initialDisk === undefined ? options.initialSource : options.initialDisk
  )
  const edits = createDocumentEdits({
    text,
    history,
    lifecycle,
    file,
    typing,
    resource: () => resource,
    isReadonly,
    // An empty text is how a file without entries is left.
    isBroken: source =>
      !!source &&
      !!openFile &&
      isJsonDocumentPath(openFile.path) &&
      !validJsonSource(readSource(source).normalized),
    publishOverlay,
    show
  })

  type Publication = DocumentSnapshot & { readonly version: SourceText }
  const [publication, setPublication] = createSignal<Publication>(
    createSnapshot(options.initialDirty === true)
  )
  const followed = heldWhileHidden(publication)
  function createSnapshot(dirty: boolean, display = false): Publication {
    const { source, revision } = text
    const projection = display ? parsed.display : parsed.current
    return {
      revision,
      editError,
      loading: isLoading,
      version: source,
      saving: file.isSaving,
      recovered: file.isRecovered,
      sourceConflict: file.conflict !== null,
      externalSourceText: file.conflict?.external ?? null,
      missing: file.disk === null && !dirty,
      get parsed() {
        return projection?.value ?? null
      },
      // Joins the text for the first one who asks.
      get source() {
        return source.toString()
      },
      dirty,
      sourceError: parsed.error,
      error: parsed.error ?? editError
    }
  }
  let publishTimer: ReturnType<typeof setTimeout> | undefined
  function publish(): void {
    clearTimeout(publishTimer)
    publishTimer = undefined
    const next = createSnapshot(file.isUnsaved(), true)
    // A command publishes into the graph; it never flushes the graph to read its own writes.
    runWithOwner(null, () => setPublication(next))
  }
  function show(error: string | null): void {
    editError = error
    publish()
  }
  const moves = heldWhileHidden(
    createMemo(() => {
      publication()
      return history.moves
    })
  )
  const versionRead = createMemo(() => publication().version)
  /** Every publication would run all of these again if they weren't lazy. Most have no reader. */
  function port<K extends keyof DocumentSnapshot>(key: K) {
    return resourcePort(createMemo(() => publication()[key], { lazy: true }))
  }

  /** Follows an edit that an editor made. Runs while a key is handled, so all else comes later. */
  function followEditor(): void {
    edits.supersede()
    parsed.invalidate()
    if (!lifecycle.failed) editError = null
    notifyEdit()
    typing.edited()
    publishTimer ??= setTimeout(publish, PUBLISH_DELAY_MS)
  }

  function parseText(): void {
    if (lifecycle.isDisposed() || !parsed.outdated) return
    parsed.refresh()
    if (!lifecycle.failed || parsed.error !== null) editError = parsed.error
    isLoading = false
    publish()
  }

  function readJson(): () => void {
    parsed.attach()
    if (text.revision) {
      if (typing.waiting) void typing.flush()
      else parseText()
    }
    let isAttached = true
    return () => {
      if (isAttached) parsed.detach()
      isAttached = false
    }
  }

  async function publishOverlay(source: DraftSource, dirty: boolean): Promise<void> {
    await lifecycle.publish(isCurrent => options.onOverlay?.({ source, dirty }, isCurrent))
  }

  /** Replaces the text with what the file holds, unless it is edited meanwhile. */
  async function loadText(source: string, isCurrent: () => boolean = () => true): Promise<boolean> {
    if (lifecycle.isDisposed()) return false
    const { revision } = text
    isLoading = true
    publish()
    try {
      if (typing.waiting) await typing.flush()
      // Apply only the changed lines, so that selections in other parts of the file are kept.
      const changesOf = document.text.length ? await loadLineChanges() : undefined
      if (lifecycle.isDisposed() || !isCurrent() || text.revision !== revision) return false
      text.replace(source, undefined, changesOf)
      parsed.refresh()
      editError = null
      file.loaded(source)
      return true
    } finally {
      isLoading = false
      publish()
    }
  }

  function enqueueLoad(operation: () => Promise<boolean>): Promise<boolean> {
    if (lifecycle.canAdmit()) edits.supersede()
    return lifecycle.enqueue(operation, false)
  }

  const parsedPort = port('parsed')
  const resource = {
    kind: 'document' as const,
    ...edits.members,
    read: followed,
    snapshot: () => createSnapshot(file.isUnsaved()),
    previewSnapshot: () => text.previewSnapshot(),
    subscribeEdits(listener: () => void): () => void {
      if (lifecycle.isDisposed()) return () => {}
      editListeners.add(listener)
      return () => {
        editListeners.delete(listener)
      }
    },
    identity: options.identity,
    revision: port('revision'),
    get path() {
      return openFile?.path ?? ''
    },
    get sourcePaths() {
      return openFile ? [openFile.path] : []
    },
    value: parsedPort,
    loading: port('loading'),
    error: port('error'),
    dirty: port('dirty'),
    history,
    document,
    source: resourcePort(() => versionRead().toString()),
    parsed: parsedPort,
    sourceError: port('sourceError'),
    editError: port('editError'),
    sourceConflict: port('sourceConflict'),
    externalSourceText: port('externalSourceText'),
    missing: port('missing'),
    saving: port('saving'),
    flush: lifecycle.flush,
    flushEdits: lifecycle.flushEdits,
    readJson,
    hasPendingWork: lifecycle.hasPendingWork,
    hasPendingEdits: () => lifecycle.pendingEdits > 0,
    hasUnsavedChangesNow: () => lifecycle.pendingEdits > 0 || file.isUnsaved(),
    load: (source: string) => enqueueLoad(() => loadText(source)),
    setEditError(message: string | null) {
      if (lifecycle.canAdmit()) show(message)
    },
    observeExternalSource: file.observeExternal,
    applyExternal: file.applyExternal,
    resolveConflict: file.resolveConflict,
    save: (expected?: Pick<DocumentSnapshot, 'revision' | 'source'>) =>
      file.save(
        () =>
          !expected ||
          (text.revision === expected.revision && text.source.toString() === expected.source)
      ),
    revert: () => file.reload(),
    async discard() {
      await file.reload(new Set())
      return !file.isUnsaved()
    },
    markClean: (source: string | null = text.source.toString()) => file.markClean(source),
    observedDisk: () => file.disk ?? null,
    diskBaseline: () => file.disk,
    isExpected: file.isExpected,
    restoreDraft: file.restoreDraft,
    holdSaves: lifecycle.holdSaves,
    close: lifecycle.close,
    dispose: lifecycle.dispose
  }

  onCleanup(lifecycle.dispose)

  if (options.initialRead) {
    const finishRead = (error = editError) => {
      if (lifecycle.isDisposed()) return
      isLoading = false
      show(error)
    }
    const controller = new AbortController()
    const initialSourceRead = createMemo(() => {
      onCleanup(() => controller.abort())
      return options.initialRead!(controller.signal)
    })
    // Apply the loaded text through the document queue, so that it can't overwrite an edit made
    // while loading.
    initialReadTail = runWithOwner(owner, () =>
      until(() => ({ source: initialSourceRead() }), { signal: controller.signal })
    )
      .then(async ({ source }) => {
        if (typeof source === 'string') await file.applyExternal(source)
        else if (source === null) await lifecycle.enqueue(async () => file.missing(), undefined)
        finishRead()
      })
      .catch(cause => {
        if (!controller.signal.aborted)
          finishRead(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        initialReadTail = null
      })
  }

  const initialSource = options.initialSource
  if (initialSource !== undefined) {
    const startsDirty = options.initialDirty === true
    if (startsDirty) {
      const before = document.text.create(readSource(options.initialDisk ?? '').normalized)
      history.add(before, [{ from: 0, to: before.length, insert: document.text }], {})
    }
    void enqueueLoad(async () => {
      // Whoever opens the file attaches its reader first.
      await Promise.resolve()
      if (text.revision) return false
      // The text is there already, but views take revision 0 for a file that isn't loaded.
      text.replace(initialSource)
      parsed.refresh()
      publish()
      return true
    })
  }

  return resource
}
