import { type Accessor, createEffect, createSignal, onCleanup, untrack } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { requestDocumentSymbols, requestWorkspaceSymbols } from '@salplabs/ide-runtime/browser'
import type { CommandBarSymbol } from './commandBarItems'
import type { ProjectQueries } from '~/files/projectQueries'
import { whenSettled } from '~/shared/settled'
import type { ProjectLifetime } from '~/project/projectOperation'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'

/** The files and symbols that the command bar offers while it is open. */
export function useCommandBarSearch(options: {
  lifetime: ProjectLifetime
  queries: Pick<ProjectQueries, 'connection' | 'connected'>
  editor: Accessor<Pick<EditorCommands, 'revealPath'> | null>
  commandBarOpen: Accessor<boolean>
  activeFilePath: Accessor<string | null>
  openExplorerFile: (path: string) => Promise<void> | void
  /** Cached project-wide file listing; Rust discovery owns the ignore policy. */
  listProjectFiles: (opened: OpenedProject) => Promise<string[]>
}) {
  const {
    lifetime,
    queries,
    editor,
    commandBarOpen,
    activeFilePath,
    openExplorerFile,
    listProjectFiles
  } = options

  const [commandFiles, setCommandFiles] = createSignal<readonly string[]>([])
  const [commandFilesLoading, setCommandFilesLoading] = createSignal(false)
  const [commandFilesError, setCommandFilesError] = createSignal<string | null>(null)
  const [commandSymbols, setCommandSymbols] = createSignal<CommandBarSymbol[]>([])
  const [commandSymbolsLoading, setCommandSymbolsLoading] = createSignal(false)

  let fileRequest = 0
  /** The listing that `commandFiles` shows in order. It stays the same while no file comes or goes. */
  let listedFiles: readonly string[] | null = null
  let symbolRequest = 0
  async function collectCommandFiles() {
    const operation = lifetime.capture()
    const request = ++fileRequest
    const isCurrent = () => request === fileRequest && operation?.isCurrent()
    if (!operation) {
      listedFiles = null
      setCommandFiles(() => [])
      setCommandFilesLoading(() => false)
      setCommandFilesError(() => null)
      return
    }
    // Files that are on show stay there meanwhile.
    if (!listedFiles) setCommandFilesLoading(() => true)
    setCommandFilesError(() => null)
    try {
      const paths = await operation.run(() => listProjectFiles(operation.project))
      if (isCurrent() && paths !== listedFiles) {
        listedFiles = paths
        setCommandFiles(() => [...paths].sort())
      }
    } catch (cause) {
      if (isCurrent()) {
        listedFiles = null
        setCommandFiles(() => [])
        setCommandFilesError(() => (cause instanceof Error ? cause.message : String(cause)))
      }
    } finally {
      if (isCurrent()) setCommandFilesLoading(() => false)
    }
  }

  async function collectCommandSymbols() {
    const request = ++symbolRequest
    const operation = queries.connected()
    const path = activeFilePath()
    const isCurrent = () =>
      request === symbolRequest && operation?.isCurrent() && activeFilePath() === path
    setCommandSymbols(() => [])
    if (!operation || !path) {
      setCommandSymbolsLoading(false)
      return
    }
    setCommandSymbolsLoading(() => true)
    try {
      const { connection } = operation
      const symbols = await operation.run(() =>
        requestDocumentSymbols(connection, connection.toFileUri(path), path)
      )
      if (isCurrent()) setCommandSymbols(() => symbols)
    } catch {
      if (isCurrent()) setCommandSymbols(() => [])
    } finally {
      if (isCurrent()) setCommandSymbolsLoading(() => false)
    }
  }

  const [workspaceSymbols, setWorkspaceSymbols] = createSignal<CommandBarSymbol[]>([])
  const [workspaceSymbolsLoading, setWorkspaceSymbolsLoading] = createSignal(false)
  let workspaceQuery: string | null = null
  let workspaceSearch: ReturnType<typeof queries.connected> = null
  let workspaceSymbolsTimer: ReturnType<typeof setTimeout> | null = null

  function cancelWorkspaceSymbols() {
    if (workspaceSymbolsTimer !== null) clearTimeout(workspaceSymbolsTimer)
    workspaceSymbolsTimer = null
    workspaceSearch?.cancel()
    workspaceSearch = null
    workspaceQuery = null
    setWorkspaceSymbols([])
    setWorkspaceSymbolsLoading(false)
  }

  /** Search symbols across the project; typing coalesces into one request. */
  function searchWorkspaceSymbols(query: string) {
    cancelWorkspaceSymbols()
    workspaceQuery = query
    const operation = queries.connected()
    if (!operation) return cancelWorkspaceSymbols
    workspaceSearch = operation
    setWorkspaceSymbolsLoading(() => true)
    workspaceSymbolsTimer = setTimeout(async () => {
      workspaceSymbolsTimer = null
      const { connection, isCurrent, signal } = operation
      if (!isCurrent()) return
      try {
        const symbols = await requestWorkspaceSymbols(
          connection,
          query,
          uri => connection.toProjectPath(uri),
          signal
        )
        if (isCurrent()) setWorkspaceSymbols(() => symbols)
      } catch {
        if (isCurrent()) setWorkspaceSymbols(() => [])
      } finally {
        if (isCurrent()) setWorkspaceSymbolsLoading(() => false)
      }
    }, 120)
    return cancelWorkspaceSymbols
  }

  createEffect(
    () => (commandBarOpen() ? ([queries.connection(), activeFilePath()] as const) : null),
    (current, previous) =>
      untrack(() => {
        if (current) {
          if (!previous) void collectCommandFiles()
          void collectCommandSymbols()
          if (previous && previous[0] !== current[0] && workspaceQuery !== null) {
            searchWorkspaceSymbols(workspaceQuery)
          }
        } else {
          symbolRequest++
          setCommandSymbols([])
          setCommandSymbolsLoading(false)
          cancelWorkspaceSymbols()
        }
      })
  )

  async function openCommandSymbol(symbol: CommandBarSymbol) {
    const operation = lifetime.capture()
    if (!operation) return
    try {
      await operation.run(() => openExplorerFile(symbol.path))
      await operation.run(whenSettled)
      await operation.run(() => editor()?.revealPath(symbol.path, symbol.line, symbol.column))
    } catch (error) {
      if (operation.isCurrent()) throw error
    }
  }

  onCleanup(
    lifetime.onEnd(() => {
      fileRequest++
      symbolRequest++
      listedFiles = null
      setCommandFiles(() => [])
      setCommandFilesError(() => null)
      setCommandSymbols(() => [])
      setCommandFilesLoading(() => false)
      setCommandSymbolsLoading(() => false)
      cancelWorkspaceSymbols()
    })
  )
  onCleanup(cancelWorkspaceSymbols)

  return {
    commandFiles,
    commandFilesLoading,
    commandFilesError,
    collectCommandFiles,
    commandSymbols,
    commandSymbolsLoading,
    workspaceSymbols,
    workspaceSymbolsLoading,
    searchWorkspaceSymbols,
    openCommandSymbol
  }
}
