import { createSignal } from '@solidjs/signals'
import { expect, it, vi } from 'vite-plus/test'
import { requestDocumentSymbols, requestWorkspaceSymbols } from '@salplabs/ide-runtime/browser'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { createWorkspaceDocuments } from '../../../test/workspace'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { createProjectLifetime } from '~/project/projectOperation'
import { createProjectQueries } from '~/files/projectQueries'
import { useCommandBarSearch } from './useCommandBarSearch'

vi.mock('@salplabs/ide-runtime/browser', () => ({
  requestDocumentSymbols: vi.fn(async () => []),
  requestWorkspaceSymbols: vi.fn(async () => [])
}))

function setup() {
  const documents = createWorkspaceDocuments()
  const opened = createTestProjectWorkspace(
    { id: 'project', name: 'demo', origin: 'native', locationKey: '/tmp/demo' },
    documents
  )
  const [connection, setConnection] = createSignal<{ toFileUri: (path: string) => string } | null>(
    null
  )
  const [activeFilePath, setActiveFilePath] = createSignal<string | null>(null)
  const [commandBarOpen, setCommandBarOpen] = createSignal(false)
  const listProjectFiles = vi.fn(async () => [] as string[])
  const scope = createLifetime()
  const signal = new AbortController().signal
  const lifetime = createProjectLifetime(opened as never, documents)
  const commands = scope.run(() =>
    useCommandBarSearch({
      lifetime,
      queries: createProjectQueries({
        documents,
        languageService: {
          connection,
          connectionNow: () => connection() && { connection: connection(), signal }
        },
        files: {}
      } as never),
      revealPath: vi.fn(),
      commandBarOpen,
      activeFilePath,
      openExplorerFile: vi.fn(),
      listProjectFiles
    })
  )
  return {
    documents,
    commands,
    scope,
    opened,
    setConnection,
    setActiveFilePath,
    setCommandBarOpen,
    listProjectFiles
  }
}

it('keeps command file lists owned by the requesting project activation', async () => {
  const f = setup()
  let finish!: (files: string[]) => void
  f.listProjectFiles.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  f.setCommandBarOpen(() => true)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  f.opened.select(() => ({ ...f.opened.projectNow() }))
  f.setCommandBarOpen(() => false)
  await vi.waitFor(() => expect(f.commands.commandFilesLoading()).toBe(false))
  f.listProjectFiles.mockResolvedValue(['BP/current.json'])
  f.setCommandBarOpen(() => true)
  await vi.waitFor(() => expect(f.commands.commandFiles()).toEqual(['BP/current.json']))
  finish(['BP/previous.json'])
  await Promise.resolve()
  expect(f.commands.commandFiles()).toEqual(['BP/current.json'])
  f.scope.dispose()
})

it('reports project file listing failures and clears the error on retry', async () => {
  const f = setup()
  f.listProjectFiles.mockRejectedValueOnce(new Error('Project files could not be read'))
  try {
    await f.commands.collectCommandFiles()
    expect(f.commands.commandFilesError()).toBe('Project files could not be read')
    expect(f.commands.commandFilesLoading()).toBe(false)
    f.listProjectFiles.mockResolvedValueOnce(['BP/recovered.json'])
    await f.commands.collectCommandFiles()
    expect(f.commands.commandFilesError()).toBeNull()
    expect(f.commands.commandFiles()).toEqual(['BP/recovered.json'])
  } finally {
    f.scope.dispose()
  }
})

it('rejects stale file-list errors after a project activation changes', async () => {
  const f = setup()
  let fail!: (cause: Error) => void
  f.listProjectFiles.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject
      })
  )
  try {
    const pending = f.commands.collectCommandFiles()
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'))
    f.opened.select(() => ({ ...f.opened.projectNow(), id: 'next-project' }))
    fail(new Error('Old project failed'))
    await pending
    expect(f.commands.commandFilesError()).toBeNull()
    expect(f.commands.commandFilesLoading()).toBe(false)
  } finally {
    f.scope.dispose()
  }
})

it.each(['document', 'workspace'])(
  'restarts an open %s symbol search when the language server reconnects',
  async mode => {
    const f = setup()
    const workspace = mode === 'workspace'
    const symbols = workspace ? f.commands.workspaceSymbols : f.commands.commandSymbols
    const loading = workspace
      ? f.commands.workspaceSymbolsLoading
      : f.commands.commandSymbolsLoading
    const request = workspace
      ? vi.mocked(requestWorkspaceSymbols)
      : vi.mocked(requestDocumentSymbols)
    const old = Promise.withResolvers<Awaited<ReturnType<typeof requestDocumentSymbols>>>()
    const found = [{ name: 'recovered', path: 'BP/a.json', kind: 1, line: 1, column: 1 }]
    request.mockReturnValueOnce(old.promise).mockResolvedValueOnce(found)
    try {
      f.setConnection({ toFileUri: path => 'file:///' + path })
      if (!workspace) f.setActiveFilePath('BP/a.json')
      f.setCommandBarOpen(true)
      await whenSettled()
      if (workspace) f.commands.searchWorkspaceSymbols('recover')
      await vi.waitFor(() => expect(request).toHaveBeenCalled())
      expect(loading()).toBe(true)
      f.setConnection(null)
      await whenSettled()
      expect(loading()).toBe(false)
      expect(symbols()).toEqual([])
      const next = { toFileUri: (path: string) => 'file:///new/' + path }
      f.setConnection(next)
      await vi.waitFor(() => expect(symbols()).toEqual(found))
      expect(request.mock.calls.at(-1)?.slice(0, 2)).toEqual([
        next,
        workspace ? 'recover' : 'file:///new/BP/a.json'
      ])
      old.resolve([])
      await whenSettled()
      expect(symbols()).toEqual(found)
      expect(loading()).toBe(false)
    } finally {
      old.resolve([])
      request.mockReset()
      f.scope.dispose()
    }
  }
)

it('does not repeat a retired symbol query on reconnect', async () => {
  const f = setup()
  const request = vi.mocked(requestWorkspaceSymbols)
  try {
    f.setConnection({ toFileUri: path => 'file:///' + path })
    f.setCommandBarOpen(true)
    await whenSettled()
    const stop = f.commands.searchWorkspaceSymbols('zombie')
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
    stop()
    f.setConnection({ toFileUri: path => 'file:///new/' + path })
    await whenSettled()
    expect(f.commands.workspaceSymbolsLoading()).toBe(false)
    expect(request.mock.calls[0]![3]?.aborted).toBe(true)
  } finally {
    request.mockReset()
    f.scope.dispose()
  }
})

it('cancels the document request on a file change and when the command bar closes', async () => {
  const f = setup()
  const request = vi.mocked(requestDocumentSymbols)
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof requestDocumentSymbols>>>()
  request.mockReturnValue(pending.promise)
  try {
    f.setConnection({ toFileUri: path => 'file:///' + path })
    f.setActiveFilePath('first.json')
    f.setCommandBarOpen(true)
    await whenSettled()
    f.setActiveFilePath('next.json')
    await whenSettled()
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[0]![3]?.aborted).toBe(true)
    f.setCommandBarOpen(false)
    await whenSettled()
    expect(request.mock.calls[1]![3]?.aborted).toBe(true)
  } finally {
    pending.resolve([])
    request.mockReset()
    f.scope.dispose()
  }
})
