import {
  Accessor,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack
} from '@solidjs/signals'

import { hostErrorFromUnknown } from '@salplabs/ide-runtime/protocol'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { browserStorage, readStored, writeStored } from '~/shared/persistentStorage'
import type { ProblemDiagnostic } from '~/workbench/problems/problems'
import { createLatePart } from '~/shared/latePart'

const MAX_BYTES = 512 * 1024

/** Serial polling; generations prevent old project/source reads publishing. */
export function useContentLogDiagnostics(options: {
  project: Accessor<OpenedProject | null>
  native: Accessor<boolean>
  files: () => Promise<string[]> | string[]
  /** Optional startup gate: when false, auto-polling waits until enabled flips true. */
  enabled?: Accessor<boolean>
}) {
  const storage = browserStorage()
  const preference = () => `salp-ide-other-packs:${options.project()?.id}`
  const [showOther, setShowOther] = createSignal(() => readStored(storage, preference()) === 'true')
  function toggleOther() {
    const next = !showOther()
    writeStored(storage, preference(), String(next))
    setShowOther(next)
  }
  const [paths, setPaths] = createSignal<string[]>([])
  const [selectedPath, setSelectedPath] = createSignal<string | null>(null)
  const [path, setPath] = createSignal<string | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [truncated, setTruncated] = createSignal(false)
  const [following, setFollowing] = createSignal(true)
  const empty = () => ({
    sources: new Map<string, string | null>(),
    text: '',
    files: [] as string[],
    root: '',
    complete: false,
    boundary: 0
  })
  const [snapshot, setSnapshot] = createSignal(empty())
  const rawText = createMemo(() => snapshot().text)
  // Loads with the first log, or when the startup is over.
  const parser = createLatePart(async () => {
    const module = await import('./contentLog')
    return () => module
  })
  const parsed = createMemo(() => {
    const { text, files, root, complete, boundary, sources } = snapshot()
    const otherPacks = new Map<string, ProblemDiagnostic[]>()
    const problems =
      parser()?.parseContentLog(text, files, root, complete, boundary, sources, otherPacks) ??
      new Map<string, ProblemDiagnostic[]>()
    return { problems, otherPacks }
  })
  let opened = Date.now()
  let identified = new Map<string, string | null | undefined>()
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let endOffset = 0n
  let cleared: { path: string; offset: bigint; anchor: Uint8Array; anchorStart: bigint } | null =
    null
  let lastRead = { text: '', start: 0n }
  let imported = false
  // Log position when the last build finished; earlier findings may be fixed.
  let buildMark: { path: string; offset: bigint } | null = null
  let markPending = false
  let textStart = 0n

  /** Character offset of `buildMark` within text starting at file byte `from`. */
  function boundaryIn(text: string, from: bigint, logPath: string | null) {
    if (!buildMark || buildMark.path !== logPath) return 0
    const relative = buildMark.offset - from
    if (relative <= 0n) return 0
    const bytes = new TextEncoder().encode(text)
    if (relative >= BigInt(bytes.length)) return text.length
    return new TextDecoder().decode(bytes.slice(0, Number(relative))).length
  }

  function stop() {
    generation++
    if (timer) clearTimeout(timer)
    timer = undefined
  }

  async function poll(current: number) {
    try {
      const [{ tauriServiceRequest }, { contentLogFolders }] = await Promise.all([
        import('@salplabs/ide-runtime/desktop'),
        parser.load()
      ])
      if (current !== generation) return
      const [result, files] = await Promise.all([
        tauriServiceRequest({
          domain: 'contentLog',
          request: { type: 'read', path: selectedPath() }
        }),
        options.files()
      ])
      if (current !== generation) return
      const root = options.project()?.locationKey ?? ''
      const changed = path() !== result.path || endOffset > BigInt(result.endOffset)
      const resetSources = changed || markPending
      if (resetSources) identified = new Map()
      if (changed) buildMark = null
      if (result.path && result.modifiedMs != null && result.modifiedMs < opened) {
        buildMark = { path: result.path, offset: BigInt(result.endOffset) }
      }
      if (root && (changed || markPending || result.text !== lastRead.text)) {
        const present = contentLogFolders(result.text)
        for (const folder of identified.keys()) if (!present.has(folder)) identified.delete(folder)
        const folders = [...present].filter(folder => !identified.has(folder))
        if (folders.length) {
          const packs = await tauriServiceRequest({
            domain: 'contentLog',
            request: { type: 'identify', projectPath: root, folders }
          }).catch(() => null)
          if (current !== generation) return
          for (const folder of folders) identified.set(folder, packs?.sources[folder])
        }
      }
      setPaths(() => result.paths)
      if (path() !== result.path) cleared = null
      setPath(() => result.path)
      endOffset = BigInt(result.endOffset)
      if (markPending && result.path) buildMark = { path: result.path, offset: endOffset }
      markPending = false
      if (cleared && endOffset < cleared.offset) cleared = null // Truncation starts a new session.
      let text = result.text
      const bytes = new TextEncoder().encode(text)
      const start = BigInt(result.startOffset)
      if (cleared && cleared.path === result.path && start <= cleared.anchorStart) {
        const anchor = bytes.slice(
          Number(cleared.anchorStart - start),
          Number(cleared.offset - start)
        )
        if (
          anchor.length !== cleared.anchor.length ||
          anchor.some((byte, index) => byte !== cleared!.anchor[index])
        )
          cleared = null
      }
      lastRead = { text, start }
      textStart = start
      if (cleared && cleared.path === result.path) {
        const skip = cleared.offset - BigInt(result.startOffset)
        if (skip > 0n) {
          text = new TextDecoder().decode(bytes.slice(Number(skip)))
          textStart = start + skip
        }
      }
      setTruncated(() => result.truncated)
      const boundary = boundaryIn(text, textStart, result.path)
      if (
        resetSources ||
        snapshot().text !== text ||
        snapshot().files !== files ||
        snapshot().root !== root ||
        snapshot().complete ||
        snapshot().boundary !== boundary
      ) {
        const sources = new Map<string, string | null>()
        for (const [folder, source] of identified)
          if (source !== undefined) sources.set(folder, source)
        setSnapshot(() => ({ text, files, root, complete: false, boundary, sources }))
      }
      setError(() => null)
    } catch (cause) {
      if (current !== generation) return
      setError(() => hostErrorFromUnknown(cause).message)
      // A manually selected session may have been deleted/rotated.
      if (selectedPath()) setSelectedPath(() => null)
    } finally {
      if (current === generation && following() && !imported)
        timer = setTimeout(() => void poll(current), 2000)
    }
  }

  const isEnabled = () => (options.enabled ? options.enabled() : true)

  function start() {
    stop()
    if (
      untrack(isEnabled) &&
      untrack(options.project) &&
      untrack(options.native) &&
      untrack(following) &&
      !imported
    )
      void poll(generation)
  }

  function clear() {
    if (path() && !imported) {
      const bytes = new TextEncoder().encode(lastRead.text)
      const anchor = bytes.slice(-128)
      cleared = {
        path: path()!,
        offset: endOffset,
        anchor,
        anchorStart: lastRead.start + BigInt(bytes.length - anchor.length)
      }
    }
    setSnapshot(() => ({ ...snapshot(), text: '' }))
  }

  async function importLog(file: File) {
    imported = true
    setFollowing(() => false)
    stop()
    const current = generation
    try {
      const [text, files] = await Promise.all([
        file.slice(Math.max(0, file.size - MAX_BYTES)).text(),
        options.files(),
        parser.load()
      ])
      if (current !== generation) return
      setPath(() => file.name)
      setTruncated(() => file.size > MAX_BYTES)
      setSnapshot(() => ({
        text:
          file.size > MAX_BYTES
            ? text.includes('\n')
              ? text.slice(text.indexOf('\n') + 1)
              : ''
            : text,
        files,
        root: options.project()?.locationKey ?? '',
        sources: new Map(),
        complete: true,
        boundary: 0
      }))
      setError(() => null)
    } catch (cause) {
      if (current === generation) setError(() => hostErrorFromUnknown(cause).message)
    }
  }

  function resume() {
    if (imported) {
      setPath(() => null)
      cleared = null
      setSnapshot(() => ({ ...snapshot(), text: '' }))
    }
    imported = false
    if (following()) start()
    else setFollowing(() => true)
  }

  /** Poll now, even while paused, and keep following if it is on. */
  function refresh() {
    start()
    if (untrack(options.project) && untrack(options.native) && !untrack(following) && !imported)
      void poll(generation)
  }

  /** Call when a build succeeds: the next read records where the log ended. */
  function markBuild() {
    if (imported || !options.native()) return
    markPending = true
    refresh()
  }

  createEffect(
    () => selectedPath(),
    () => {
      untrack(() => {
        imported = false
        cleared = null
        setSnapshot(() => ({ ...snapshot(), text: '' }))
        refresh()
      })
    },
    { defer: true }
  )
  createEffect(
    () => following(),
    () => {
      if (!imported) untrack(start)
    },
    { defer: true }
  )
  createEffect(
    () => isEnabled(),
    enabled => {
      if (!enabled) return
      parser.load().catch(() => {}) // The next log asks again, and says when that fails.
      if (!imported && timer === undefined) untrack(start)
    },
    { defer: true }
  )
  createEffect(
    () => [options.project()?.id, options.native()] as const,
    () => {
      untrack(() => {
        stop()
        setPaths(() => [])
        setPath(() => null)
        setSelectedPath(() => null)
        opened = Date.now()
        identified = new Map()
        setSnapshot(empty)
        setError(() => null)
        setTruncated(() => false)
        cleared = null
        lastRead = { text: '', start: 0n }
        buildMark = null
        markPending = false
        imported = false
        setFollowing(() => true)
        start()
      })
    }
  )
  onCleanup(stop)
  return {
    problems: createMemo(() => parsed().problems),
    otherPacks: createMemo(() => parsed().otherPacks),
    showOther,
    toggleOther,
    rawText,
    paths,
    selectedPath,
    setSelectedPath,
    path,
    error,
    truncated,
    following,
    setFollowing,
    clear,
    importLog,
    resume,
    markBuild
  }
}
