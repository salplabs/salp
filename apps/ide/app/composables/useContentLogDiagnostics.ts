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
import { browserStorage, readStored, writeStored } from '~/utils/persistentStorage'
import type { ProblemDiagnostic } from '~/utils/problems'
import { createLatePart } from '~/runtime/latePart'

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
  const paths = createSignal<string[]>([])
  const selectedPath = createSignal<string | null>(null)
  const path = createSignal<string | null>(null)
  const error = createSignal<string | null>(null)
  const truncated = createSignal(false)
  const following = createSignal(true)
  const empty = () => ({
    sources: new Map<string, string | null>(),
    text: '',
    files: [] as string[],
    root: '',
    complete: false,
    boundary: 0
  })
  const snapshot = createSignal(empty())
  const rawText = createMemo(() => snapshot[0]().text)
  // Loads with the first log, or when the startup is over.
  const parser = createLatePart(async () => {
    const module = await import('~/utils/contentLog')
    return () => module
  })
  const parsed = createMemo(() => {
    const { text, files, root, complete, boundary, sources } = snapshot[0]()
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
          request: { type: 'read', path: selectedPath[0]() }
        }),
        options.files()
      ])
      if (current !== generation) return
      const root = options.project()?.locationKey ?? ''
      const changed = path[0]() !== result.path || endOffset > BigInt(result.endOffset)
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
      paths[1](() => result.paths)
      if (path[0]() !== result.path) cleared = null
      path[1](() => result.path)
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
      truncated[1](() => result.truncated)
      const boundary = boundaryIn(text, textStart, result.path)
      if (
        resetSources ||
        snapshot[0]().text !== text ||
        snapshot[0]().files !== files ||
        snapshot[0]().root !== root ||
        snapshot[0]().complete ||
        snapshot[0]().boundary !== boundary
      ) {
        const sources = new Map<string, string | null>()
        for (const [folder, source] of identified)
          if (source !== undefined) sources.set(folder, source)
        snapshot[1](() => ({ text, files, root, complete: false, boundary, sources }))
      }
      error[1](() => null)
    } catch (cause) {
      if (current !== generation) return
      error[1](() => hostErrorFromUnknown(cause).message)
      // A manually selected session may have been deleted/rotated.
      if (selectedPath[0]()) selectedPath[1](() => null)
    } finally {
      if (current === generation && following[0]() && !imported)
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
      untrack(following[0]) &&
      !imported
    )
      void poll(generation)
  }

  function clear() {
    if (path[0]() && !imported) {
      const bytes = new TextEncoder().encode(lastRead.text)
      const anchor = bytes.slice(-128)
      cleared = {
        path: path[0]()!,
        offset: endOffset,
        anchor,
        anchorStart: lastRead.start + BigInt(bytes.length - anchor.length)
      }
    }
    snapshot[1](() => ({ ...snapshot[0](), text: '' }))
  }

  async function importLog(file: File) {
    imported = true
    following[1](() => false)
    stop()
    const current = generation
    try {
      const [text, files] = await Promise.all([
        file.slice(Math.max(0, file.size - MAX_BYTES)).text(),
        options.files(),
        parser.load()
      ])
      if (current !== generation) return
      path[1](() => file.name)
      truncated[1](() => file.size > MAX_BYTES)
      snapshot[1](() => ({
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
      error[1](() => null)
    } catch (cause) {
      if (current === generation) error[1](() => hostErrorFromUnknown(cause).message)
    }
  }

  function resume() {
    if (imported) {
      path[1](() => null)
      cleared = null
      snapshot[1](() => ({ ...snapshot[0](), text: '' }))
    }
    imported = false
    if (following[0]()) start()
    else following[1](() => true)
  }

  /** Poll now, even while paused, and keep following if it is on. */
  function refresh() {
    start()
    if (untrack(options.project) && untrack(options.native) && !untrack(following[0]) && !imported)
      void poll(generation)
  }

  /** Call when a build succeeds: the next read records where the log ended. */
  function markBuild() {
    if (imported || !options.native()) return
    markPending = true
    refresh()
  }

  createEffect(
    () => selectedPath[0](),
    () => {
      untrack(() => {
        imported = false
        cleared = null
        snapshot[1](() => ({ ...snapshot[0](), text: '' }))
        refresh()
      })
    },
    { defer: true }
  )
  createEffect(
    () => following[0](),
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
        paths[1](() => [])
        path[1](() => null)
        selectedPath[1](() => null)
        opened = Date.now()
        identified = new Map()
        snapshot[1](empty)
        error[1](() => null)
        truncated[1](() => false)
        cleared = null
        lastRead = { text: '', start: 0n }
        buildMark = null
        markPending = false
        imported = false
        following[1](() => true)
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
    path,
    error,
    truncated,
    following,
    clear,
    importLog,
    resume,
    markBuild
  }
}
