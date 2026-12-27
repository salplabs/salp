import {
  Accessor,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack
} from '@solidjs/signals'

import { hostErrorFromUnknown } from '@salpland/ide-runtime/protocol'
import type { OpenedProject } from '@salpland/ide-runtime/browser/shell'
import { parseContentLog } from '~/utils/contentLog'

const MAX_BYTES = 512 * 1024

/** Serial polling; generations prevent old project/source reads publishing. */
export function useContentLogDiagnostics(options: {
  project: Accessor<OpenedProject | null>
  native: Accessor<boolean>
  files: () => Promise<string[]> | string[]
  /** Optional startup gate: when false, auto-polling waits until enabled flips true. */
  enabled?: Accessor<boolean>
}) {
  const paths = createSignal<string[]>([])
  const selectedPath = createSignal<string | null>(null)
  const path = createSignal<string | null>(null)
  const error = createSignal<string | null>(null)
  const truncated = createSignal(false)
  const following = createSignal(true)
  const snapshot = createSignal({
    text: '',
    files: [] as string[],
    root: '',
    complete: false,
    boundary: 0
  })
  const rawText = createMemo(() => snapshot[0]().text)
  const problems = createMemo(() =>
    parseContentLog(
      snapshot[0]().text,
      snapshot[0]().files,
      snapshot[0]().root,
      snapshot[0]().complete,
      snapshot[0]().boundary
    )
  )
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
      const { tauriServiceRequest } = await import('@salpland/ide-runtime/desktop')
      if (current !== generation) return
      const [result, files] = await Promise.all([
        tauriServiceRequest({
          domain: 'contentLog',
          request: { type: 'read', path: selectedPath[0]() }
        }),
        options.files()
      ])
      if (current !== generation) return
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
      const root = options.project()?.locationKey ?? ''
      const boundary = boundaryIn(text, textStart, result.path)
      if (
        snapshot[0]().text !== text ||
        snapshot[0]().files !== files ||
        snapshot[0]().root !== root ||
        snapshot[0]().complete ||
        snapshot[0]().boundary !== boundary
      ) {
        snapshot[1](() => ({ text, files, root, complete: false, boundary }))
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
        options.files()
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
      if (enabled && !imported && timer === undefined) untrack(start)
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
        snapshot[1](() => ({ text: '', files: [], root: '', complete: false, boundary: 0 }))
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
    problems,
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
