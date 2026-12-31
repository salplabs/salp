import { Strings } from '@salpland/columns'
import { SharedTape, Tape } from '@salpland/json-source/tape'
import {
  changesTo,
  EditorDocument,
  plainText,
  singleSelection,
  type Changes,
  type LineEnding
} from '@salpland/pegea/document'
import { ResourceTransactions, type ResourceTransaction } from '@salpland/ide-core/workspace'
import {
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  until,
  untrack
} from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { DocumentHistory } from '../editor/documentHistory'
import { readSource, SourceText } from '../editor/sourceText'
import type {
  DocumentCommitOptions,
  DocumentTransformOptions,
  DocumentResource,
  DocumentResourceOptions,
  ProjectDocumentResourceOptions,
  DocumentSnapshot
} from './editorResourceTypes'
import { createResourceLifecycle } from './resourceLifecycle'
import { isReadonlyResourcePath } from './resourceAccess'

/** What reads the whole file waits until typing pauses, which is longer than between two keys. */
const TYPING_PAUSE_MS = 200
/** Everything around the editor learns about its edits after the frame that shows them. */
const PUBLISH_DELAY_MS = 16

function orderedChanges(changes: Changes): Changes {
  for (let i = 1; i < changes.length; i++) {
    const prev = changes[i - 1]!
    const next = changes[i]!
    if (prev.from > next.from || (prev.from === next.from && prev.to > next.to))
      return [...changes].sort((a, b) => a.from - b.from || a.to - b.to)
  }
  return changes
}

/** Shared project-backed document adapter used by files and feature sessions. */
export function createProjectDocumentResource<T>(
  options: ProjectDocumentResourceOptions<T>
): DocumentResource<T> {
  const services = options.services
  const resource = createDocumentResource({
    identity: options.identity,
    readonly: () => options.readonly?.() || isReadonlyResourcePath(options.path()),
    sourcePath: options.path,
    parse: options.parse,
    readValue: options.readValue,
    initialSource: options.initialSource,
    initialDirty: options.initialDirty,
    initialRead: options.load,
    optional: options.optional,
    onOverlay: ({ source, dirty }, isCurrent) => {
      if (isCurrent && !isCurrent()) return
      // Admission can precede a queued transform or strict parse by several
      // frames. Schedule its completed revision too. The frame queue deduplicates.
      services?.previewEdit?.(options.path(), resource)
      return services?.publishOverlay?.(options.path(), source, dirty)
    },
    save: async () => {
      const save = services?.saveText
      if (!save) throw new Error(`Text persistence is not available for ${options.path()}.`)
      if ((await save(options.path(), resource.snapshot().source)) === false) {
        throw new Error(`Could not save ${options.path()}.`)
      }
    },
    revert:
      options.revert ??
      (services ? async () => services.readExternalText?.(options.path()) : undefined)
  })
  // An editor can open before the workspace binds its preview services.
  if (services) resource.subscribeEdits?.(() => services.previewEdit?.(options.path(), resource))
  return resource
}

/**
 * The authoritative editable source resource. Parsing, conflict handling,
 * history, overlays, and persistence all live behind this one contract.
 */
export function createDocumentResource<T>(
  options: DocumentResourceOptions<T>
): DocumentResource<T> {
  const lifetime = createLifetime()
  try {
    return lifetime.run(() => createOwnedDocumentResource(options, lifetime.dispose))
  } catch (error) {
    lifetime.dispose()
    throw error
  }
}

function createOwnedDocumentResource<T>(
  options: DocumentResourceOptions<T>,
  disposeOwner: () => void
): DocumentResource<T> {
  const owner = getOwner()!
  const sourcePath = options.sourcePath
  // Editors change this text directly. It never changes without `draft` following in the same call.
  const initial = readSource(options.initialSource ?? '')
  const history = new DocumentHistory(
    {
      get document() {
        return document
      },
      source: () => draft.source,
      createTransaction: () => joinTransaction(transactionOwner.create()),
      moveTransaction: direction => void move(direction).catch(() => undefined),
      write,
      moved: selection => {
        historyRestore = { revision: draft.revision, selection, byEditor: true }
        noteEditorEdit()
      }
    },
    {
      limit: options.historyLimit ?? 100,
      track: () => {
        publication()
      },
      // Menus follow this, and must not be built again for every key.
      trackMoves: () => {
        moves()
      }
    }
  )
  const document: EditorDocument = new EditorDocument(initial.normalized, plainText, history)
  // Commands own this plain draft. Only immutable publications enter Solid's graph.
  // Positions shared by every change since the last preview frame. Prefix
  // and suffix lengths stay valid across arbitrarily many edits and undo.
  let previewVersion = 0,
    previewLength = document.text.length
  let prefix = Infinity,
    suffix = Infinity
  let parseVersion = 0,
    parseLength = document.text.length
  let parsePrefix = Infinity,
    parseSuffix = Infinity
  const draft = {
    source: new SourceText(document.text, initial.ending, options.initialSource ?? ''),
    parsed: null as T | null,
    revision: 0,
    sourceError: null as string | null,
    editError: null as string | null,
    sourceConflict: false,
    externalSourceText: null as string | null,
    // Whoever shows the text before it was read has to know that it is not empty.
    loading: !!options.initialRead,
    recovered: false
  }
  type Publication = DocumentSnapshot<T> & { readonly version: SourceText }
  const [publication, setPublication] = createSignal<Publication>(
    createSnapshot(options.initialDirty === true)
  )
  /** Last disk contents observed by load/save/external apply; used for save conflict checks. */
  let observedDiskSource: string | null = options.initialSource ?? null
  /** The last comparison with the disk, which has to read the whole file. */
  let compared: { source: SourceText; disk: string; isSame: boolean } | undefined
  function matchesDisk(): boolean {
    const { source } = draft
    if (observedDiskSource === null) return true
    if (compared?.source !== source || compared.disk !== observedDiskSource)
      compared = {
        source,
        disk: observedDiskSource,
        isSame: observedDiskSource === source.toString()
      }
    return compared.isSame
  }
  function createSnapshot(dirty: boolean): Publication {
    const { source, ...rest } = draft
    return {
      ...rest,
      version: source,
      // Joins the text for the first one who asks.
      get source() {
        return source.toString()
      },
      dirty,
      error: draft.sourceError ?? draft.editError
    }
  }
  function snapshot(): Publication {
    return untrack(() =>
      createSnapshot(
        // Undo can return to the saved position after the file on disk has changed.
        draft.recovered || lifecycle.failed || history.dirty || !matchesDisk()
      )
    )
  }
  let publishTimer: ReturnType<typeof setTimeout> | undefined
  function publish(): void {
    clearTimeout(publishTimer)
    publishTimer = undefined
    const next = snapshot()
    // A command publishes into the graph; it never flushes the graph to read its own writes.
    runWithOwner(null, () => setPublication(next))
  }
  const moves = createMemo(() => {
    publication()
    return history.moves
  })
  const dirtyRead = createMemo(() => publication().dirty)
  const errorRead = createMemo(() => publication().error)
  const versionRead = createMemo(() => publication().version)
  function port<K extends Exclude<keyof typeof draft, 'source'>>(key: K) {
    const readField = createMemo(() => publication()[key])
    return {
      get value() {
        return readField()
      }
    }
  }
  let isWriting = false
  /** Changes the text without treating it as the edit of a user. */
  function write(ending: LineEnding, apply: () => void, source?: string): void {
    isWriting = true
    try {
      apply()
    } finally {
      isWriting = false
      draft.source = new SourceText(document.text, ending, source)
      draft.revision++
    }
  }
  /** Replaces the text. Views keep their place, because only the difference changes. */
  function writeString(source: string, record?: (changes: Changes) => void): void {
    const { normalized, ending } = readSource(source)
    const changes = changesTo(document.text, normalized)
    if (changes.length || ending !== draft.source.ending) record?.(changes)
    write(ending, () => document.apply(changes), source)
  }
  document.canEdit = () =>
    !options.readonly?.() && lifecycle.isOpen() && !lifecycle.reserved && !isWriting
  document.subscribe(({ before, after, changes }) => {
    if (changes.length) {
      const from = changes[0]!.from
      const tail = before.length - changes[changes.length - 1]!.to
      prefix = Math.min(prefix, from)
      suffix = Math.min(suffix, tail)
      parsePrefix = Math.min(parsePrefix, from)
      parseSuffix = Math.min(parseSuffix, tail)
    }
    if (isWriting || !changes.length) {
      // Another language only describes the same characters differently.
      if (!isWriting && after !== draft.source.text) draft.source = draft.source.withText(after)
      return
    }
    draft.source = new SourceText(after, draft.source.ending)
    draft.revision++
    noteEditorEdit()
  })
  /** Follows an edit that an editor made. Runs while a key is handled, so all else comes later. */
  function noteEditorEdit(): void {
    sourceIntent++
    reloadIntent++
    draft.sourceError = null
    if (!lifecycle.failed) draft.editError = null
    for (const listener of [...editListeners]) listener()
    transactionOwner.changed()
    isOverlayOutdated = true
    scheduleDeferredParse()
    publishTimer ??= setTimeout(publish, PUBLISH_DELAY_MS)
  }

  type ParseRequest = {
    source: string
    controller: AbortController
    waiter: AbortController
    cancel(): void
  }
  type ParseAnswer = { request: ParseRequest; value: T }
  const [parseRequest, setParseRequest] = createSignal<ParseRequest | null>(null)
  let activeParse: ParseRequest | null = null
  const parseRead = createMemo<ParseAnswer | null>(() => {
    const request = parseRequest()
    if (!request || !options.parse) return null
    onCleanup(() => request.controller.abort())
    return options
      .parse(request.source, request.controller.signal)
      .then(value => ({ request, value }))
  })
  /** Latest undo/redo result, so the active view can restore its selection. */
  let historyRestore: { revision: number; selection?: unknown; byEditor?: boolean } | null = null
  let deferredParseTimer: ReturnType<typeof setTimeout> | null = null
  let isParseDue = false
  /** Editors changed the text since it was last published to the project. */
  let isOverlayOutdated = false
  let deferredParseTail: Promise<void> | null = null
  let resolveDeferredParse: (() => void) | null = null
  let deferredParseActive = 0
  let runDeferredParse: (() => Promise<void>) | null = null
  let initialReadTail: Promise<void> | null = null
  let sourceIntent = 0
  let reloadIntent = 0
  let conflictGeneration = 0
  let transactionOwner = new ResourceTransactions()

  const editListeners = new Set<() => void>()
  const lifecycle = createResourceLifecycle({
    readonly: options.readonly,
    revision: () => draft.revision,
    setError: message => {
      draft.editError = message
      publish()
    },
    onStateChange: () => publish(),
    onEditAdmission: () => {
      for (const listener of [...editListeners]) listener()
    },
    pending: () => deferredParseTail ?? initialReadTail,
    flushPending: flushParse,
    dispose() {
      activeParse?.cancel()
      editListeners.clear()
      draft.loading = false
      clearTimeout(publishTimer)
      if (deferredParseTimer) clearTimeout(deferredParseTimer)
      deferredParseTimer = null
      resolveDeferredParse?.()
      resolveDeferredParse = null
      deferredParseTail = null
      disposeOwner()
    }
  })
  const enqueue = lifecycle.enqueue
  const enqueueSource = <R>(operation: () => Promise<R>, rejected = false as R, edit = false) => {
    if (lifecycle.canAdmit()) {
      sourceIntent++
      reloadIntent++
    }
    return enqueue(operation, rejected, edit)
  }

  async function parseSource(
    sourceValue: string
  ): Promise<{ ok: true; value: T } | { ok: false; error: string; aborted?: boolean }> {
    const controller = new AbortController()
    const waiter = new AbortController()
    const request: ParseRequest = {
      source: sourceValue,
      controller,
      waiter,
      cancel: () => {
        controller.abort()
        waiter.abort()
      }
    }
    activeParse?.cancel()
    activeParse = request
    runWithOwner(null, () => setParseRequest(request))
    try {
      // Native acknowledgement correlates the settled graph answer with this
      // admitted request. Abort disposes its waiter even if transport ignores it.
      const result = await runWithOwner(owner, () =>
        until(
          () => {
            if (parseRequest() !== request) return undefined
            const parsed = parseRead()
            return parsed?.request === request ? parsed : undefined
          },
          { signal: waiter.signal }
        )
      )
      return { ok: true, value: result.value }
    } catch (cause) {
      return {
        ok: false,
        error: cause instanceof Error ? cause.message : String(cause),
        aborted: waiter.signal.aborted && cause === waiter.signal.reason
      }
    } finally {
      if (activeParse === request) activeParse = null
    }
  }

  /** Editors of the text alone have no use for the parsed value, so it is left out for them. */
  let isParsedUsed = true
  let isParsedOutdated = false

  function readSharedValue(
    exactChanges?: Changes
  ): { ok: true; value: T } | { ok: false; error: string } {
    const shared = SharedTape.of(document)
    if (exactChanges) shared.catchUpChanges(document, exactChanges)
    else if (parsePrefix !== Infinity)
      shared.catchUp(document, {
        base: parseVersion,
        from: parsePrefix,
        to: parseLength - parseSuffix,
        added: document.text.length - parsePrefix - parseSuffix
      })
    else shared.catchUp(document)
    parseVersion = document.version
    parseLength = document.text.length
    parsePrefix = parseSuffix = Infinity
    try {
      return { ok: true, value: options.readValue!(document) }
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
    }
  }

  function validateSharedSource(sourceValue: string): { ok: true } | { ok: false; error: string } {
    if (options.optional && !sourceValue.length) return { ok: true }
    const { normalized } = readSource(sourceValue)
    const probe = new Tape(normalized, new Strings())
    if (probe.isBroken || !probe.count) return { ok: false, error: 'Incomplete JSONC' }
    return { ok: true }
  }

  async function parseDraft(): Promise<void> {
    if (options.readValue) {
      if (lifecycle.isDisposed()) return
      const result = readSharedValue()
      isParsedOutdated = false
      if (result.ok) {
        draft.parsed = result.value
        draft.sourceError = null
        if (!lifecycle.failed) draft.editError = null
      } else {
        draft.sourceError = result.error
        draft.editError = result.error
      }
      draft.loading = false
      publish()
      return
    }
    const { revision, source } = draft
    const result = await parseSource(source.toString())
    if (lifecycle.isDisposed() || draft.revision !== revision || (!result.ok && result.aborted))
      return
    isParsedOutdated = false
    if (result.ok) {
      draft.parsed = result.value
      draft.sourceError = null
      if (!lifecycle.failed) draft.editError = null
    } else {
      draft.sourceError = result.error
      draft.editError = result.error
    }
    draft.loading = false
    publish()
  }

  function useParsed(isUsed: boolean): void {
    if (isParsedUsed === isUsed) return
    isParsedUsed = isUsed
    if (!isUsed || !isParsedOutdated || lifecycle.isDisposed()) return
    // Nobody may see the value of an older text, so this looks like a file that is being opened.
    draft.parsed = null
    draft.loading = true
    publish()
    scheduleDeferredParse()
    void flushParse()
  }

  function scheduleDeferredParse(): void {
    isParseDue = true
    if (!deferredParseTail) {
      deferredParseTail = new Promise<void>(resolve => {
        resolveDeferredParse = resolve
      })
    }
    if (deferredParseTimer) clearTimeout(deferredParseTimer)
    runDeferredParse = async () => {
      deferredParseTimer = null
      const isDue = isParseDue
      isParseDue = false
      deferredParseActive++
      try {
        if (isDue && !lifecycle.isDisposed()) {
          if (isOverlayOutdated) {
            isOverlayOutdated = false
            // A failure stays visible as the error of the resource, and the file stays unsaved.
            await emitOverlay(() => draft.source.toString(), snapshot().dirty).catch(
              () => undefined
            )
          }
          if (isParsedUsed) await parseDraft()
          else isParsedOutdated = true
        }
      } finally {
        deferredParseActive--
        // A newer commit may have scheduled another debounce timer while this
        // parse was running. Keep the shared flush promise alive until that
        // newest source has also been parsed.
        if (!deferredParseActive && !deferredParseTimer && !isParseDue) {
          const resolve = resolveDeferredParse
          resolveDeferredParse = null
          deferredParseTail = null
          resolve?.()
        }
      }
    }
    deferredParseTimer = setTimeout(() => {
      const run = runDeferredParse
      runDeferredParse = null
      void run?.()
    }, TYPING_PAUSE_MS)
  }

  async function emitOverlay(sourceValue: () => string, dirtyValue: boolean): Promise<void> {
    if (!options.onOverlay) return
    const source = sourceValue()
    await lifecycle.publish(isCurrent =>
      options.onOverlay?.({ source, dirty: dirtyValue }, isCurrent)
    )
  }

  async function loadAndPublishClean(
    sourceValue: string,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (!(await loadNow(sourceValue, true, isCurrent))) return false
    await emitOverlay(() => sourceValue, false)
    return true
  }

  async function loadNow(
    sourceValue: string,
    resetHistory = false,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (lifecycle.isDisposed()) return false
    // A previously accepted text debounce must not supersede this strict read
    // when its timer fires. Drain that source before starting the next query.
    if (deferredParseTail) await flushParse()
    if (lifecycle.isDisposed()) return false
    const { revision } = draft
    isParsedOutdated = !isParsedUsed
    if (options.readValue) {
      if (lifecycle.isDisposed() || !isCurrent() || draft.revision !== revision) return false
      writeString(sourceValue, absorb)
      if (!isParsedUsed) {
        finishReplaceDraft(null, resetHistory ? sourceValue : undefined)
        return true
      }
      const result = readSharedValue()
      if (!result.ok) {
        if (resetHistory) observedDiskSource = sourceValue
        draft.sourceError = result.error
        publish()
        return false
      }
      finishReplaceDraft(result.value, resetHistory ? sourceValue : undefined)
      return true
    }
    const result = isParsedUsed
      ? await parseSource(sourceValue)
      : { ok: true as const, value: null }
    // Someone who typed in the meantime must not lose it.
    if (lifecycle.isDisposed() || !isCurrent() || draft.revision !== revision) return false
    if (!result.ok) {
      if (result.aborted) return false
      // An external file is still the disk baseline while its JSON is incomplete.
      if (resetHistory) observedDiskSource = sourceValue
      writeString(sourceValue, absorb)
      draft.sourceError = result.error
      publish()
      return false
    }

    replaceDraft(sourceValue, result.value, resetHistory ? sourceValue : undefined)
    return true
  }

  function finishReplaceDraft(parsed: T | null, baseline?: string | null): void {
    draft.parsed = parsed
    draft.sourceError = null
    draft.editError = null
    draft.sourceConflict = false
    draft.externalSourceText = null
    history.close()
    if (baseline !== undefined) {
      draft.recovered = false
      history.reset()
      transactionOwner.changed()
      history.markClean()
      observedDiskSource = baseline
    }
    publish()
  }

  /**
   * Replace the draft with a parsed source. Passing `baseline` also resets
   * history and records it as the observed disk text (`null` = never on disk).
   */
  function replaceDraft(sourceValue: string, parsed: T | null, baseline?: string | null): void {
    writeString(sourceValue, absorb)
    finishReplaceDraft(parsed, baseline)
  }

  function observeWrite(source: string) {
    if (lifecycle.isDisposed()) return
    observedDiskSource = source
    publish()
  }

  async function applyExternalNow(
    sourceValue: string
  ): Promise<'applied' | 'conflict' | 'ignored'> {
    if (lifecycle.isDisposed()) return 'ignored'
    if (sourceValue === draft.source.toString()) {
      // A queued decision belongs to this conflict, not a future one.
      if (draft.sourceConflict) conflictGeneration++
      draft.sourceConflict = false
      draft.externalSourceText = null
      observedDiskSource = sourceValue
      return 'ignored'
    }
    if (snapshot().dirty) {
      draft.sourceConflict = true
      draft.externalSourceText = sourceValue
      publish()
      return 'conflict'
    }
    const { revision } = draft
    if (await loadNow(sourceValue, true)) return 'applied'
    // Typing got in the way of the new version, so now the two are in conflict.
    if (!lifecycle.isDisposed() && draft.revision !== revision && snapshot().dirty)
      return applyExternalNow(sourceValue)
    return 'ignored'
  }

  async function resolveConflictNow(
    useExternal: boolean,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (lifecycle.isDisposed()) return false
    const external = draft.externalSourceText
    if (useExternal && external !== null) return loadAndPublishClean(external, isCurrent)
    if (!useExternal) observedDiskSource = external
    draft.sourceConflict = false
    draft.externalSourceText = null
    publish()
    return true
  }

  function writeSource(
    sourceValue: string | Changes,
    commitOptions: DocumentCommitOptions,
    result: { ok: true; value: T | null } | { ok: false; error: string },
    deferred: boolean,
    readAfter?: () => { ok: true; value: T } | { ok: false; error: string }
  ): void {
    const { addHistory = true, amend, historyGroup, selections, transaction } = commitOptions
    if (historyGroup === undefined) history.close()
    const record = (changes: Changes) => {
      if (!addHistory || (amend && history.dirty && history.position > 0)) absorb(changes)
      else
        history.add(document.text, changes, {
          ...selections,
          group: historyGroup,
          transaction: transaction && joinTransaction(transaction)
        })
    }
    if (typeof sourceValue === 'string') writeString(sourceValue, record)
    else {
      record(sourceValue)
      write(draft.source.ending, () => document.apply(sourceValue))
    }
    if (!addHistory) history.close()
    const resolved = readAfter ? readAfter() : result
    if (resolved.ok && !deferred) {
      draft.parsed = resolved.value
      isParsedOutdated = false
    }
    draft.sourceError = resolved.ok ? null : resolved.error
    draft.editError = resolved.ok ? null : resolved.error
    transactionOwner.changed()
    if (deferred) scheduleDeferredParse()
    publish()
  }

  function absorb(changes: Changes): void {
    history.absorb(document.text, changes)
  }

  function joinTransaction(transaction: ResourceTransaction): ResourceTransaction {
    transaction.members.add(resource)
    return transaction
  }

  function canStageSource(expectedRevision: number): boolean {
    return (
      !options.readonly?.() &&
      !lifecycle.isDisposed() &&
      (lifecycle.isOpen() || lifecycle.reserved) &&
      (!lifecycle.pendingMutation || lifecycle.reserved) &&
      !deferredParseTail &&
      draft.revision === expectedRevision
    )
  }

  // Workspace batches preflight every member, then stage all changes without awaiting.
  function stageSource(
    next: string | Changes,
    expectedRevision: number,
    transaction?: ResourceTransaction
  ): boolean {
    if (!canStageSource(expectedRevision)) return false
    reloadIntent++
    writeSource(next, { transaction }, { ok: true, value: draft.parsed }, true)
    return true
  }

  function publishSource(): Promise<void> {
    const source = draft.source
    const changed = snapshot().dirty
    const version = draft.revision
    return enqueue(
      async () => {
        if (version === draft.revision) await emitOverlay(() => source.toString(), changed)
      },
      undefined,
      false,
      lifecycle.reserved
    ).then(flushParse, async cause => {
      await flushParse()
      throw cause
    })
  }

  async function commitNow(
    sourceValue: string,
    commitOptions: DocumentCommitOptions = {},
    allowInvalid = false
  ): Promise<boolean> {
    if (lifecycle.isDisposed() || options.readonly?.()) return false
    const deferred = commitOptions.deferParse === true
    if (!deferred && deferredParseTail) await flushParse()
    if (lifecycle.isDisposed()) return false
    if (options.readValue) {
      if (!deferred && !allowInvalid) {
        const valid = validateSharedSource(sourceValue)
        if (!valid.ok) {
          draft.editError = valid.error
          publish()
          return false
        }
      }
      if (options.readonly?.() || (commitOptions.isCurrent && !commitOptions.isCurrent()))
        return false
      if (!isParsedUsed) isParsedOutdated = true
      writeSource(
        sourceValue,
        commitOptions,
        { ok: true, value: draft.parsed },
        deferred,
        !deferred && isParsedUsed ? () => readSharedValue() : undefined
      )
      await emitOverlay(() => sourceValue, snapshot().dirty)
      return true
    }
    const { revision } = draft
    const result = deferred
      ? { ok: true as const, value: draft.parsed as T }
      : await parseSource(sourceValue)
    // An editor may have changed the text that this commit was made for.
    if (lifecycle.isDisposed() || draft.revision !== revision) return false
    if (!result.ok && result.aborted) return false
    if (!result.ok && !allowInvalid) {
      draft.editError = result.error
      publish()
      return false
    }
    if (options.readonly?.() || (commitOptions.isCurrent && !commitOptions.isCurrent()))
      return false

    writeSource(sourceValue, commitOptions, result, deferred)
    await emitOverlay(() => sourceValue, snapshot().dirty)
    return true
  }

  async function commitChangesNow(
    rawChanges: Changes,
    commitOptions: DocumentCommitOptions = {},
    allowInvalid = false
  ): Promise<boolean> {
    if (lifecycle.isDisposed() || options.readonly?.()) return false
    const deferred = commitOptions.deferParse === true
    if (!deferred && deferredParseTail) await flushParse()
    if (lifecycle.isDisposed()) return false
    const changes = orderedChanges(rawChanges)
    if (options.readValue) {
      if (options.readonly?.() || (commitOptions.isCurrent && !commitOptions.isCurrent()))
        return false
      if (!isParsedUsed) isParsedOutdated = true
      writeSource(
        changes,
        commitOptions,
        { ok: true, value: draft.parsed },
        deferred,
        !deferred && isParsedUsed ? () => readSharedValue(changes) : undefined
      )
      await emitOverlay(() => draft.source.toString(), snapshot().dirty)
      return true
    }
    const { revision } = draft
    const needsParse = !deferred && isParsedUsed
    const result = needsParse
      ? await parseSource(
          new SourceText(document.text.edit(changes), draft.source.ending).toString()
        )
      : { ok: true as const, value: draft.parsed as T }
    if (lifecycle.isDisposed() || draft.revision !== revision) return false
    if (!result.ok && result.aborted) return false
    if (!result.ok && !allowInvalid) {
      draft.editError = result.error
      publish()
      return false
    }
    if (options.readonly?.() || (commitOptions.isCurrent && !commitOptions.isCurrent()))
      return false

    if (!isParsedUsed) isParsedOutdated = true
    writeSource(changes, commitOptions, result, deferred)
    await emitOverlay(() => draft.source.toString(), snapshot().dirty)
    return true
  }

  const reserveTransaction = () => lifecycle.reserve(flushParse)

  const nextTransaction = (direction: 'undo' | 'redo') =>
    (direction === 'undo' ? history.peekUndo() : history.peekRedo())?.transaction

  function canStageTransaction(
    transaction: ResourceTransaction,
    direction: 'undo' | 'redo'
  ): boolean {
    return nextTransaction(direction) === transaction && canStageSource(draft.revision)
  }

  function stageTransaction(transaction: ResourceTransaction, direction: 'undo' | 'redo'): void {
    const moved = canStageTransaction(transaction, direction) ? history.move(direction) : null
    if (!moved) throw new Error('Resource transaction staging invariant failed.')
    reloadIntent++
    draft.sourceError = null
    draft.editError = null
    historyRestore = {
      revision: draft.revision,
      selection: moved.selection ?? singleSelection(moved.landing)
    }
    transactionOwner.changed()
    scheduleDeferredParse()
    publish()
  }

  async function withLoading<R>(operation: () => Promise<R>): Promise<R> {
    draft.loading = true
    publish()
    try {
      return await operation()
    } finally {
      draft.loading = false
      publish()
    }
  }

  function markClean(disk: string | null = draft.source.toString()) {
    draft.recovered = false
    lifecycle.failed = false
    history.close()
    history.markClean()
    observedDiskSource = disk
    publish()
  }

  /** Disk contents last observed by load/save/external apply. */
  function observedDisk(): string | null {
    return observedDiskSource
  }

  function diskBaseline(): string | null | undefined {
    if (observedDiskSource !== null) return observedDiskSource
    // Revert treats an optional file without a disk version as absent, too.
    return options.optional ? null : undefined
  }

  /**
   * Compare live disk text to the last observed version. Marks a conflict when
   * they diverge. With no prior version, an existing file is also a conflict;
   * the writer separately permits a confirmed absent file on its first save.
   * Not a filesystem CAS — TOCTOU remains between check and write.
   */
  function detectDiskConflict(diskSource: string): boolean {
    if (diskSource === observedDiskSource) return false
    if (diskSource === draft.source.toString() && !snapshot().dirty) {
      observedDiskSource = diskSource
      return false
    }
    draft.sourceConflict = true
    draft.externalSourceText = diskSource
    publish()
    return true
  }

  function setEditError(message: string | null): void {
    if (!lifecycle.canAdmit()) return
    draft.editError = message
    publish()
  }

  function observeExternalSource(source: string | null, expectedRevision?: number): boolean {
    if (
      !lifecycle.canAdmit() ||
      !draft.sourceConflict ||
      (expectedRevision !== undefined && draft.revision !== expectedRevision)
    )
      return false
    draft.externalSourceText = source
    publish()
    return true
  }

  function load(sourceValue: string, resetHistory = false): Promise<boolean> {
    return enqueueSource(() => withLoading(() => loadNow(sourceValue, resetHistory)))
  }

  function applyExternal(sourceValue: string): Promise<'applied' | 'conflict' | 'ignored'> {
    return enqueue(() => withLoading(() => applyExternalNow(sourceValue)), 'ignored' as const)
  }

  function resolveConflict(useExternal: boolean, expectedRevision?: number): Promise<boolean> {
    if (!draft.sourceConflict || !lifecycle.canAdmit()) return Promise.resolve(false)
    sourceIntent++
    const intent = ++reloadIntent
    const conflict = conflictGeneration
    const isCurrent = () =>
      conflictGeneration === conflict &&
      reloadIntent === intent &&
      (expectedRevision === undefined || draft.revision === expectedRevision)
    const savePending = lifecycle.pendingSave
    const resolve = () =>
      enqueue(async () => {
        if (!isCurrent() || !draft.sourceConflict) return false
        if (useExternal && savePending) {
          if (!options.revert) return false
          const current = await options.revert()
          if (current === undefined || !isCurrent()) return false
          draft.externalSourceText = current
          publish()
        }
        return resolveConflictNow(useExternal, isCurrent)
      }, false)
    return useExternal ? lifecycle.enqueueSave(resolve, false) : resolve()
  }

  function commit(
    sourceValue: string,
    commitOptions: DocumentCommitOptions = {}
  ): Promise<boolean> {
    return enqueueSource(() => commitNow(sourceValue, commitOptions), false, true)
  }

  function commitSource(
    sourceValue: string,
    commitOptions: DocumentCommitOptions = {}
  ): Promise<boolean> {
    return enqueueSource(() => commitNow(sourceValue, commitOptions, true), false, true)
  }

  function transform(
    update: (source: string, parsed: T | null) => string | null | Promise<string | null>,
    options: DocumentTransformOptions = {}
  ): Promise<boolean> {
    if (lifecycle.canAdmit()) reloadIntent++
    const intent = sourceIntent
    return enqueue(
      async () => {
        if (lifecycle.isDisposed() || sourceIntent !== intent || options.isCurrent?.() === false)
          return false
        // Text editors may defer parsing. A structured edit must see the value
        // belonging to its source, never the previous text editor projection.
        if (deferredParseTail) await flushParse()
        if (isParsedOutdated) await parseDraft()
        if (lifecycle.isDisposed() || sourceIntent !== intent || options.isCurrent?.() === false)
          return false
        const before = draft.source.toString()
        const beforeRevision = draft.revision
        const isCurrent = () =>
          !lifecycle.isDisposed() &&
          sourceIntent === intent &&
          draft.revision === beforeRevision &&
          options.isCurrent?.() !== false
        const next = await lifecycle.prepare(() =>
          update(before, draft.sourceError ? null : draft.parsed)
        )
        if (next === null || !isCurrent()) return false
        if (next === before) return true
        return commitNow(next, { ...options, isCurrent }, options.allowInvalid === true)
      },
      false,
      true
    )
  }

  function edit(
    collect: (document: EditorDocument) => Changes | null | Promise<Changes | null>,
    options: DocumentTransformOptions = {}
  ): Promise<boolean> {
    if (lifecycle.canAdmit()) reloadIntent++
    const intent = sourceIntent
    return enqueue(
      async () => {
        if (lifecycle.isDisposed() || sourceIntent !== intent || options.isCurrent?.() === false)
          return false
        if (deferredParseTail) await flushParse()
        if (lifecycle.isDisposed() || sourceIntent !== intent || options.isCurrent?.() === false)
          return false
        const beforeRevision = draft.revision
        const isCurrent = () =>
          !lifecycle.isDisposed() &&
          sourceIntent === intent &&
          draft.revision === beforeRevision &&
          options.isCurrent?.() !== false
        const changes = await lifecycle.prepare(() => collect(document))
        if (changes === null || !isCurrent()) return false
        if (!changes.length) return true
        return commitChangesNow(changes, { ...options, isCurrent }, options.allowInvalid === true)
      },
      false,
      true
    )
  }

  async function flushParse(): Promise<void> {
    while (deferredParseTail) {
      if (deferredParseTimer && runDeferredParse) {
        clearTimeout(deferredParseTimer)
        const run = runDeferredParse
        runDeferredParse = null
        await run()
      }
      if (deferredParseTail) await deferredParseTail
    }
  }

  function move(
    direction: 'undo' | 'redo',
    options?: Pick<DocumentCommitOptions, 'isCurrent'>
  ): Promise<boolean> {
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    sourceIntent++
    reloadIntent++
    const transaction = nextTransaction(direction)
    return (transaction?.owner ?? transactionOwner).moveResource(
      resource,
      direction,
      options?.isCurrent
    )
  }
  function undo(options?: Pick<DocumentCommitOptions, 'isCurrent'>): Promise<boolean> {
    return move('undo', options)
  }
  function redo(options?: Pick<DocumentCommitOptions, 'isCurrent'>): Promise<boolean> {
    return move('redo', options)
  }

  async function saveNow(): Promise<boolean> {
    if (lifecycle.isDisposed() || !lifecycle.isOpen()) return false
    if (draft.sourceConflict || !snapshot().dirty || !options.save) return false
    const savedSource = draft.source.toString()
    return lifecycle.save(async isCurrent => {
      await options.save!()
      if (!isCurrent()) observeWrite(savedSource)
    }, markClean)
  }

  /**
   * Drop drafts for an optional file that was never on disk. Keeps
   * `observedDisk` null so the next save is still allowed to create it.
   */
  async function clearAbsentDocument(isCurrent: () => boolean): Promise<boolean> {
    if (lifecycle.isDisposed() || !isCurrent()) return false
    replaceDraft('', null, null)
    await emitOverlay(() => '', false)
    return true
  }

  async function revertNow(isCurrent: () => boolean): Promise<boolean> {
    if (lifecycle.isDisposed() || !lifecycle.isOpen() || !options.revert) return false
    const source = await options.revert()
    if (!isCurrent()) return false
    if (source === undefined) {
      // Only an optional file may read as absent. Clear drafts when it was never
      // observed; a previously loaded file that vanished is a failed revert.
      return options.optional && observedDiskSource === null
        ? clearAbsentDocument(isCurrent)
        : false
    }
    return loadAndPublishClean(source, isCurrent)
  }

  function save(): Promise<boolean> {
    return lifecycle.enqueueSave(async () => {
      await lifecycle.flushMutations()
      return saveNow()
    }, false)
  }

  function revert(): Promise<boolean> {
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    sourceIntent++
    const intent = ++reloadIntent
    const isCurrent = () => reloadIntent === intent
    return lifecycle.enqueueSave(
      () => enqueue(() => (isCurrent() ? revertNow(isCurrent) : Promise.resolve(false)), false),
      false
    )
  }

  const parsedPort = port('parsed')
  const resource = {
    kind: 'document' as const,
    read: publication,
    snapshot,
    previewSnapshot() {
      const { revision, source } = draft
      const { text } = source
      const sourceEdit =
        prefix === Infinity
          ? undefined
          : {
              base: previewVersion,
              from: prefix,
              to: previewLength - suffix,
              added: text.length - prefix - suffix
            }
      const { version } = document
      previewVersion = version
      previewLength = text.length
      prefix = suffix = Infinity
      return {
        revision,
        text,
        version,
        sourceEdit,
        get source() {
          return source.toString()
        }
      }
    },
    subscribeEdits(listener: () => void): () => void {
      if (lifecycle.isDisposed()) return () => {}
      editListeners.add(listener)
      return () => {
        editListeners.delete(listener)
      }
    },
    identity: options.identity,
    revision: port('revision'),
    get sourcePaths() {
      const path = typeof sourcePath === 'function' ? sourcePath() : sourcePath
      return path ? [path] : []
    },
    value: parsedPort,
    loading: port('loading'),
    error: {
      get value() {
        return errorRead()
      }
    },
    dirty: {
      get value() {
        return dirtyRead()
      }
    },
    history,
    document,
    source: {
      get value() {
        return versionRead().toString()
      }
    },
    parsed: parsedPort,
    sourceError: port('sourceError'),
    editError: port('editError'),
    sourceConflict: port('sourceConflict'),
    externalSourceText: port('externalSourceText'),
    flush: lifecycle.flush,
    flushEdits: lifecycle.flushEdits,
    useParsed,
    hasPendingWork: lifecycle.hasPendingWork,
    hasPendingEdits: () => lifecycle.pendingEdits > 0,
    hasUnsavedChanges: () => lifecycle.pendingEdits > 0 || snapshot().dirty,
    load,
    setEditError,
    observeExternalSource,
    applyExternal,
    resolveConflict,
    commit,
    commitSource,
    transform,
    edit,
    createTransaction: (scope?: object) => transactionOwner.create(scope),
    setTransactionOwner: (owner: ResourceTransactions) => {
      transactionOwner = owner
    },
    transactionEntries: (direction: 'undo' | 'redo') => history.transactionEntries(direction),
    reserveTransaction,
    canStageTransaction,
    stageTransaction,
    canStageSource,
    stageSource,
    publishSource,
    historyRestore: () =>
      historyRestore?.revision === draft.revision
        ? { selection: historyRestore.selection, byEditor: historyRestore.byEditor }
        : undefined,
    undo,
    redo,
    save,
    revert,
    markClean,
    observedDisk,
    observeWrite,
    diskBaseline,
    detectDiskConflict,
    restoreDraft: (
      draftSource: string,
      baseline: string | null | undefined,
      disk: string | null | undefined
    ) =>
      enqueueSource(
        async () => {
          if (lifecycle.isDisposed() || !lifecycle.isOpen()) return false
          await loadNow(baseline ?? '', true)
          if (lifecycle.isDisposed()) return false
          draft.recovered = true
          if (!(await commitNow(draftSource, {}, true)) || lifecycle.isDisposed()) return false
          observedDiskSource = baseline ?? null
          // A draft of a file that never existed, which still does not, has no
          // newer project version; an unreadable file or unknown baseline does.
          draft.sourceConflict = baseline === undefined || disk === undefined || baseline !== disk
          draft.externalSourceText = draft.sourceConflict ? (disk ?? null) : null
          publish()
          return draft.source.toString() === draftSource
        },
        false,
        true
      ),
    close: lifecycle.close,
    dispose: lifecycle.dispose
  }

  onCleanup(lifecycle.dispose)

  if (options.initialRead) {
    const finishRead = async () => {
      if (lifecycle.isDisposed()) return
      draft.loading = false
      publish()
    }
    const controller = new AbortController()
    const initialSourceRead = createMemo(() => {
      onCleanup(() => controller.abort())
      return options.initialRead!(controller.signal)
    })
    // The source read and parser are native async nodes; applying a read still
    // enters the document queue so an already admitted edit keeps its identity.
    initialReadTail = runWithOwner(owner, () =>
      until(() => ({ source: initialSourceRead() }), { signal: controller.signal })
    )
      .then(async ({ source }) => {
        if (source !== undefined && !lifecycle.isDisposed()) await applyExternal(source)
        else await enqueue(finishRead, undefined)
      })
      .catch(cause =>
        enqueue(async () => {
          if (!lifecycle.isDisposed() && !controller.signal.aborted) {
            draft.editError = cause instanceof Error ? cause.message : String(cause)
            await finishRead()
          }
        }, undefined)
      )
      .finally(() => {
        initialReadTail = null
      })
  }

  const initialSource = options.initialSource
  if (initialSource !== undefined) {
    const startsDirty = options.initialDirty === true
    if (startsDirty) {
      const { text } = document
      history.add(text.create(''), [{ from: 0, to: 0, insert: text }], {})
    }
    void enqueueSource(() =>
      withLoading(async () => {
        const { revision } = draft
        // Whoever creates this resource first has to say whether the parsed value is needed.
        await Promise.resolve()
        return loadNow(initialSource, !startsDirty, () => draft.revision === revision)
      })
    )
  }

  return resource
}
