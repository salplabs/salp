import { Cell } from '~/shared/cell'
import { createSignal } from '@solidjs/signals'
import type { LspWorkDoneProgress } from './client/appLanguageClient'
import type { LanguageLog } from './languageLog'

/** Initial project scan, while the server reports it. */
export type LanguageServiceIndexing = {
  /** 0–100, or null before the file count is known. */
  percentage: number | null
  message: string | null
  /** Replaces the default "Indexing" label, e.g. while an extension compiles. */
  label?: string
}

/** Work-done progress token the server uses for the initial scan. */
const INDEXING_PROGRESS_TOKEN = 'salp/indexing'
/** Work-done progress token for compiling an extension the first time. */
const EXTENSION_PROGRESS_TOKEN = 'salp/extensions'

/** What the connected server knows about the project: how far its index is, and its revision. */
export function createLanguageIndex(log: LanguageLog) {
  const revision = new Cell(0)
  const builtRevision = new Cell(0)
  const ready = new Cell(false)
  const [failure, setFailure] = createSignal<string | null>(null)
  const [diagnosticsSettled, setDiagnosticsSettled] = createSignal(false)
  const [indexing, setIndexing] = createSignal<LanguageServiceIndexing | null>(null)
  /** The scan, which shows again once an extension has been compiled. */
  let scan: LanguageServiceIndexing | null = null

  /** An extension's guest compiling on first use, shown like indexing. */
  function recordCompile(value: LspWorkDoneProgress) {
    if (value.kind === 'end') {
      setIndexing(scan)
      return
    }
    if (value.kind === 'begin' && value.title) log.add('info', `${value.title}…`)
    setIndexing({
      percentage: null,
      message: value.message ?? null,
      label: value.title ? `${value.title}…` : 'Compiling extension…'
    })
  }

  function recordScan(value: LspWorkDoneProgress) {
    if (value.kind === 'end') {
      scan = null
      setIndexing(null)
      log.add('info', value.message ?? 'Indexing stopped.')
      return
    }
    if (value.kind === 'begin') log.add('info', `${value.title ?? 'Indexing project'}…`)
    scan = {
      percentage:
        typeof value.percentage === 'number'
          ? Math.max(0, Math.min(100, Math.round(value.percentage)))
          : (scan?.percentage ?? null),
      message: value.message ?? scan?.message ?? null
    }
    setIndexing(scan)
  }

  return {
    /** Revision of the Rust project index visible to preview consumers. */
    revision: () => revision.value,
    /** Changes when the index takes in a finished build, without an edit. */
    builtRevision: () => builtRevision.value,
    builtRevisionNow: () => builtRevision.now,
    ready: () => ready.value,
    failure,
    diagnosticsSettled,
    /** The server's initial project scan, or null when it is not running. */
    indexing,
    revisionNow: () => revision.now,
    isReadyNow: () => ready.now,
    /** The files that the index has read changed. */
    changed: () => void revision.set(revision.now + 1),
    built: () => builtRevision.set(builtRevision.now + 1),
    complete() {
      ready.set(true)
      setFailure(null)
      revision.set(revision.now + 1)
    },
    fail(message: string) {
      ready.set(false)
      setFailure(message)
    },
    settleDiagnostics: () => void setDiagnosticsSettled(true),
    recordProgress(token: unknown, value: LspWorkDoneProgress) {
      if (token === INDEXING_PROGRESS_TOKEN) recordScan(value)
      else if (token === EXTENSION_PROGRESS_TOKEN) recordCompile(value)
    },
    /** Starts over for the next server. Revisions go on. */
    reset() {
      scan = null
      setIndexing(null)
      setDiagnosticsSettled(false)
      ready.set(false)
      setFailure(null)
    }
  }
}

export type LanguageIndex = ReturnType<typeof createLanguageIndex>
