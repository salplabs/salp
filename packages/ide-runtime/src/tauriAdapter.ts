import { servicePayload } from './serviceClient'
/**
 * Desktop host facades that are not plain `Request` envelopes:
 * project/terminal/git/fs objects,
 * pickers/reveal, and extension application-data FS. One-shot domain calls
 * use `tauriServiceRequest` directly.
 */

import { Channel } from '@tauri-apps/api/core'
import { captureSessionChanges, isDraftChange, wholeChange } from './sessionChanges'
import { assertSalpCapabilities, HostFailure } from './protocol'
import type {
  TerminalWriteRequest,
  RecentProject,
  NativeProjectLibrary,
  SessionIdRequest
} from '@salplabs/protocol'
export type { NativeProjectLibrary } from '@salplabs/protocol'
import { toScaffoldRequest } from './scaffold'
import type { ProjectRootRequest } from '@salplabs/protocol'
import { ensureNativeProtocol } from './nativeProtocol'
import { ownProjectSession } from './sessionLifecycle'
import { nativeInvoke } from './nativeInvoke'
import type {
  BuildChange,
  SourceDelta,
  BuildOptions,
  BuildStats,
  FsEntry,
  NativeTerminalEvent,
  NativeTerminalOpened,
  NativeTerminalSession,
  ProjectFileSystem,
  ProjectSession,
  SalpCapabilities,
  ScaffoldOptions,
  ScaffoldCatalog,
  ScaffoldResult,
  ScaffoldLibraryResult
} from './contracts'
import type { ExtensionFileStore } from './extensions'
import { tauriServiceRequest } from './tauriServiceTransport'

async function invoke<T>(...args: Parameters<typeof nativeInvoke>): Promise<T> {
  await ensureNativeProtocol([])
  return nativeInvoke<T>(...args)
}

export async function loadTauriCapabilities(): Promise<SalpCapabilities> {
  await ensureNativeProtocol()
  const result = await tauriServiceRequest({ domain: 'project', request: { type: 'capabilities' } })
  assertSalpCapabilities(result)
  return servicePayload(result)
}

/** Discover authored project files through the shared Rust project walker. */
export async function discoverNativeProjectFiles(rootPath: string): Promise<string[]> {
  const result = await tauriServiceRequest({
    domain: 'fs',
    request: { type: 'discoverFiles', rootPath }
  })
  return result.paths
}

export async function pickNativeProjectDirectory(): Promise<string> {
  return invoke<string>('pick_project_directory')
}

export async function pickNativeProjectLibraryDirectory(): Promise<string> {
  return invoke<string>('pick_project_library_directory')
}

/** A `com.mojang` folder the user picked, for Minecraft installs Salp cannot find. */
export async function pickNativeMinecraftDirectory(): Promise<string> {
  return invoke<string>('pick_minecraft_directory')
}

export async function scaffoldNativeProject(
  path: string,
  options: ScaffoldOptions
): Promise<ScaffoldResult> {
  const result = await tauriServiceRequest({
    domain: 'project',
    request: { type: 'scaffold', path, options: toScaffoldRequest(options) }
  })
  return servicePayload(result)
}

export async function scaffoldNativeLibraryProject(
  libraryPath: string,
  options: ScaffoldOptions
): Promise<ScaffoldLibraryResult> {
  const result = await tauriServiceRequest({
    domain: 'project',
    request: { type: 'scaffoldLibrary', libraryPath, options: toScaffoldRequest(options) }
  })
  return servicePayload(result)
}

export async function loadScaffoldCatalog(): Promise<ScaffoldCatalog> {
  const result = await tauriServiceRequest({ domain: 'hub', request: { type: 'scaffoldCatalog' } })
  return servicePayload(result)
}

export async function openNativeProjectSession(
  path: string,
  options?: BuildOptions & { lazy?: boolean }
): Promise<{ sessionId: string } & ProjectSession> {
  let openOptions: BuildOptions = options ? { ...options } : {}
  let sessionId = ''
  let opening: Promise<string> | null = null
  let disposed = false
  /** Whether the session hears of file events. Without them it can't track changes. */
  let following = false
  let unfollowing: Promise<unknown> = Promise.resolve()

  async function ensureSession(): Promise<string> {
    if (disposed) throw new Error('Project session is closed')
    if (sessionId) return sessionId
    if (!opening) {
      opening = (async () => {
        await ensureNativeProtocol()
        const opened = await tauriServiceRequest({
          domain: 'build',
          request: { type: 'openSession', path, options: openOptions }
        })
        // A pending dispose owns release, including a late open and its error.
        sessionId = opened.sessionId
        if (disposed) throw new Error('Project session is closed')
        // Replacing covers the build after this open; a later reopen must not repeat it.
        if (openOptions.overwrite) {
          const { overwrite: _overwrite, ...kept } = openOptions
          openOptions = kept
        }
        return sessionId
      })().finally(() => {
        opening = null
      })
    }
    return opening
  }

  if (!options?.lazy) {
    await ensureSession()
  }

  return {
    get sessionId() {
      return sessionId
    },
    ...ownProjectSession({
      async exportSession(request) {
        const id = await ensureSession()
        const { type: _type, ...result } = await tauriServiceRequest({
          domain: 'build',
          request: { type: 'export', ...request, path, sessionId: id }
        })
        return result
      },
      async dependencyGraph() {
        const id = await ensureSession()
        return servicePayload(
          await tauriServiceRequest({
            domain: 'build',
            request: { type: 'dependencyGraph', sessionId: id }
          })
        )
      },
      async build(
        progress?: (phase: string) => void,
        options?: { tracked?: boolean; full?: boolean }
      ): Promise<BuildStats> {
        const id = await ensureSession()
        progress?.('build-start')
        const result = await tauriServiceRequest({
          domain: 'build',
          request: {
            type: 'buildSession',
            sessionId: id,
            tracked: options?.tracked && following,
            full: options?.full
          }
        })
        progress?.('build-complete')
        return servicePayload(result)
      },
      async watch(changed): Promise<() => void> {
        const id = await ensureSession()
        const enable = (enabled: boolean) =>
          tauriServiceRequest({
            domain: 'build',
            request: { type: 'watchSession', sessionId: id, enabled }
          })
        await unfollowing
        await enable(true)
        following = true
        let stopped = false
        void (async () => {
          while (!stopped) {
            const delta = await tauriServiceRequest({
              domain: 'build',
              request: { type: 'nextChanges', sessionId: id }
            })
            if (!stopped && delta.changed.length) changed()
          }
        })().catch(cause => {
          // Waiting also ends when the watch stops or the session closes.
          if (stopped || disposed) return
          following = false
          console.warn('[salp] Stopped following project files.', cause)
        })
        return () => {
          if (stopped) return
          stopped = true
          following = false
          if (!disposed) unfollowing = enable(false).catch(() => undefined)
        }
      },
      async lint(lintOptions) {
        const result = await tauriServiceRequest({
          domain: 'lint',
          request: { type: 'run', ...lintOptions, rootPath: path }
        })
        return servicePayload(result)
      },
      async applyChanges(
        changes: BuildChange[],
        progress?: (phase: string) => void
      ): Promise<SourceDelta> {
        // Saved-only sessions read current files from disk on first open/build, so
        // pre-open mutations do not need to force an eager native session open.
        if (!sessionId && !opening && openOptions.savedOnly) {
          return { revision: 0, changed: [] }
        }
        // The host would only leave drafts out, so their text does not have to get there.
        if (openOptions.savedOnly) {
          changes = changes.filter(change => !isDraftChange(change))
          if (!changes.length) return { revision: 0, changed: [] }
        }
        const id = await ensureSession()
        const captured = captureSessionChanges(changes).map(wholeChange)
        progress?.('changes-start')
        const result = await tauriServiceRequest({
          domain: 'build',
          request: { type: 'applyChanges', sessionId: id, changes: captured }
        })
        progress?.('changes-complete')
        return servicePayload(result)
      },
      async setMode(mode): Promise<void> {
        openOptions = { ...openOptions, mode }
        if (!sessionId) return
        await tauriServiceRequest({
          domain: 'build',
          request: { type: 'setMode', sessionId, mode }
        })
      },
      async configure({ profile, targets, overwrite }): Promise<void> {
        // Replacing applies to the next build only; a reopen must not repeat it.
        const { mode: _mode, overwrite: _overwrite, ...rest } = openOptions
        const next = { ...rest, profile, targets }
        if (!sessionId) {
          openOptions = overwrite ? { ...next, overwrite } : next
          return
        }
        await tauriServiceRequest({
          domain: 'build',
          request: { type: 'setProfile', sessionId, profile, targets, overwrite }
        })
        // Only settings the service accepted carry over to a reopen.
        openOptions = next
      },
      async flushCache(): Promise<void> {
        if (!sessionId) return
        await tauriServiceRequest({
          domain: 'build',
          request: { type: 'flushSession', sessionId }
        })
      },
      cancel(): void {
        if (!sessionId) return
        void tauriServiceRequest({
          domain: 'build',
          request: { type: 'cancelSession', sessionId }
        })
      },
      async dispose(): Promise<void> {
        disposed = true
        const pendingOpen = opening
        if (!sessionId && pendingOpen) {
          await pendingOpen.catch(() => undefined)
        }
        if (!sessionId) return
        const id = sessionId
        sessionId = ''
        await tauriServiceRequest({
          domain: 'build',
          request: { type: 'disposeSession', sessionId: id }
        })
      }
    })
  }
}

export async function openNativeTerminalSession(
  rootPath: string,
  onEvent: (event: NativeTerminalEvent) => void
): Promise<NativeTerminalSession> {
  await ensureNativeProtocol([])
  // The session streams over its own channel, so no event is broadcast or
  // filtered by id, and output printed before `open` resolves is not lost.
  let closing: Promise<void> | undefined
  const output = new Channel<NativeTerminalEvent>()
  output.onmessage = event => {
    if (!closing) onEvent(event)
  }
  const opened = await invoke<NativeTerminalOpened>('open_native_terminal_session', {
    request: { rootPath } satisfies ProjectRootRequest,
    onOutput: output
  })
  const closed = () =>
    Promise.reject(
      new HostFailure({
        code: 'closed',
        message: 'Terminal session is closed',
        paths: [],
        causes: []
      })
    )
  return {
    sessionId: opened.sessionId,
    shell: opened.shell,
    cwd: opened.cwd,
    cwdProbe: opened.cwdProbe,
    write: input =>
      closing
        ? closed()
        : invoke<void>('write_native_terminal_session', {
            request: { sessionId: opened.sessionId, input } satisfies TerminalWriteRequest
          }),
    interrupt: () =>
      closing
        ? closed()
        : invoke<void>('interrupt_native_terminal_session', {
            request: { sessionId: opened.sessionId } satisfies SessionIdRequest
          }),
    close: () => {
      closing ??= invoke<void>('close_native_terminal_session', {
        request: { sessionId: opened.sessionId } satisfies SessionIdRequest
      })
      void closing.catch(() => undefined)
      return closing
    }
  }
}

export function createNativeFileSystem(rootPath: string): ProjectFileSystem {
  return {
    async list(path = ''): Promise<FsEntry[]> {
      const result = await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'listEntries', rootPath, path }
      })
      return result.entries
    },
    async readText(path: string): Promise<string> {
      const result = await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'readText', rootPath, path }
      })
      return result.contents
    },
    async readBytes(path: string): Promise<Uint8Array> {
      const result = await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'readBytes', rootPath, path }
      })
      return result.contents
    },
    async writeText(path: string, content: string): Promise<void> {
      await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'writeText', rootPath, path, content }
      })
    },
    async writeBytes(path: string, bytes: Uint8Array): Promise<void> {
      await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'writeBytes', rootPath, path, contents: bytes }
      })
    },
    async writeFiles(files) {
      await tauriServiceRequest({
        domain: 'fs',
        request: {
          type: 'writeFiles',
          rootPath,
          files: files.map(file => ({ path: file.path, contents: file.bytes }))
        }
      })
    },
    async createFile(path: string, content = ''): Promise<void> {
      const { exists } = await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'createFile', rootPath, path, content }
      })
      if (exists) throw new Error(`Cannot write to an existing destination: ${path}`)
    },
    async createDirectory(path: string): Promise<void> {
      await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'createDirectory', rootPath, path }
      })
    },
    async remove(path: string): Promise<void> {
      await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'removePath', rootPath, path }
      })
    },
    async rename(from: string, to: string): Promise<void> {
      await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'renamePath', rootPath, from, to }
      })
    },
    async copy(from: string, to: string): Promise<void> {
      await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'copyPath', rootPath, from, to }
      })
    },
    async exists(path: string): Promise<boolean> {
      const result = await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'pathExists', rootPath, path }
      })
      return result.exists
    }
  }
}

export async function revealNativePath(path: string): Promise<void> {
  const { revealItemInDir } = await import('@tauri-apps/plugin-opener')
  await revealItemInDir(path)
}

export async function revealNativeProjectPath(rootPath: string, path: string): Promise<void> {
  const separator = rootPath.includes('\\') ? '\\' : '/'
  const absolute = [rootPath.replace(/[\\/]+$/, ''), path.replace(/^[\\/]+|[\\/]+$/g, '')]
    .filter(Boolean)
    .join(separator)
  await revealNativePath(absolute)
}

/** Global extension store: the shell names its root, the service `fs` domain reads it. */
export function createNativeExtensionFileSystem(): ExtensionFileStore {
  let root: Promise<string> | undefined
  const rootPath = () => {
    if (root) return root
    const pending = invoke<string>('global_extension_root').catch(error => {
      if (root === pending) root = undefined
      throw error
    })
    root = pending
    return pending
  }
  return {
    async list(path = '') {
      return (
        await tauriServiceRequest({
          domain: 'fs',
          request: { type: 'listEntries', rootPath: await rootPath(), path }
        })
      ).entries
    },
    async readText(path: string) {
      return (
        await tauriServiceRequest({
          domain: 'fs',
          request: { type: 'readText', rootPath: await rootPath(), path }
        })
      ).contents
    },
    async remove(path: string) {
      await tauriServiceRequest({
        domain: 'fs',
        request: { type: 'removePath', rootPath: await rootPath(), path }
      })
    }
  }
}

export async function loadNativeRecentProjects(): Promise<RecentProject[]> {
  const result = await tauriServiceRequest({ domain: 'hub', request: { type: 'listRecent' } })
  return result.projects
}

export async function saveNativeRecentProject(entry: RecentProject): Promise<void> {
  await tauriServiceRequest({ domain: 'hub', request: { type: 'saveRecent', entry } })
}

export async function removeNativeRecentProject(id: string): Promise<void> {
  await tauriServiceRequest({ domain: 'hub', request: { type: 'removeRecent', id } })
}

export async function loadNativeProjectLibraries(): Promise<NativeProjectLibrary[]> {
  const result = await tauriServiceRequest({ domain: 'hub', request: { type: 'listLibraries' } })
  return result.libraries
}

export async function saveNativeProjectLibrary(entry: NativeProjectLibrary): Promise<void> {
  await tauriServiceRequest({ domain: 'hub', request: { type: 'saveLibrary', entry } })
}

export async function removeNativeProjectLibrary(id: string): Promise<void> {
  await tauriServiceRequest({ domain: 'hub', request: { type: 'removeLibrary', id } })
}

export async function loadNativeProjectFavorites(): Promise<string[]> {
  const result = await tauriServiceRequest({ domain: 'hub', request: { type: 'listFavorites' } })
  return result.paths
}

export async function saveNativeProjectFavorite(path: string, favorite: boolean): Promise<void> {
  await tauriServiceRequest({ domain: 'hub', request: { type: 'setFavorite', path, favorite } })
}
