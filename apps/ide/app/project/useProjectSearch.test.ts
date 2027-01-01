import { editorServices } from '../../test/editorServices'
import { describe, expect, it, vi } from 'vite-plus/test'
import { createProjectSearch, type SearchDocument } from '@salplabs/ide-runtime/browser'
import { resolveWebProjectDirectoryHandle } from '@salplabs/ide-runtime/browser/hub'
import { createSearch } from '../../solid/runtime/panels/search'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createIdeDocuments } from '~/files/useIdeDocuments'
import { useIdeSidebarHost } from '~/shell/useIdeSidebarHost'
import { useSidebarRequests } from '~/shell/useSidebarRequests'
import { createLifetime } from '~/runtime/owner'
import { whenSettled } from '~/runtime/settled'
import { createProjectLifetime } from '~/utils/projectOperation'
import { useProjectSearch } from './useProjectSearch'

vi.mock('@salplabs/ide-runtime/browser', () => ({ createProjectSearch: vi.fn() }))
vi.mock('@salplabs/ide-runtime/browser/hub', () => ({
  resolveWebProjectDirectoryHandle: vi.fn()
}))

function setup() {
  const documents = createIdeDocuments()
  const readText = vi.fn(async () => '{"old":true}')
  const writeText = vi.fn(async () => {})
  const publishOverlay = vi.fn()
  documents.resources.bindServices(editorServices({ readExternalText: readText, publishOverlay }))
  const opened = createTestProjectWorkspace(
    {
      id: 'project',
      name: 'demo',
      origin: 'native',
      locationKey: '/tmp/demo',
      fs: { readText, writeText },
      session: { applyChanges: vi.fn(async () => {}) }
    },
    documents
  )
  const search = {
    planReplace: vi.fn(async (_query: unknown, replacement: string, docs: SearchDocument[]) =>
      docs.map(doc => ({
        path: doc.path,
        before: doc.source,
        after: doc.source.replaceAll('old', replacement),
        replacements: 1
      }))
    ),
    dispose: vi.fn(async () => {}),
    find: vi.fn(async () => [])
  }
  vi.mocked(createProjectSearch).mockResolvedValue(search)
  const toast = { add: vi.fn() }
  const scope = createLifetime()
  const lifetime = createProjectLifetime(opened as never, documents)
  const commands = scope.run(() =>
    useProjectSearch({ lifetime, documents, toast, markProjectIndexDirty: vi.fn() })
  )
  return { documents, commands, readText, writeText, search, scope, opened, toast }
}

const query = { pattern: 'old', caseSensitive: false, regex: false }

describe('project replacement', () => {
  it('passes the browser directory handle to Rust-backed project search', async () => {
    const { commands, scope, opened } = setup()
    const handle = {} as FileSystemDirectoryHandle
    vi.mocked(resolveWebProjectDirectoryHandle).mockResolvedValue(handle)
    opened.select(() => ({
      ...opened.projectNow(),
      origin: 'opfs',
      locationKey: 'opfs:fixture'
    }))
    await commands.onProjectSearch({ pattern: 'old', caseSensitive: false, regex: false })
    expect(createProjectSearch).toHaveBeenCalledWith(
      expect.objectContaining({ directoryHandle: handle })
    )
    scope.dispose()
  })

  it('refuses grouped undo after an intervening member edit', async () => {
    const { documents, commands, scope } = setup()
    await commands.onProjectReplace(query, 'new', ['RP/a.json', 'RP/b.json'])
    await Promise.all(
      documents.resources.documents().map(file => documents.getResource(file.path)!.flush())
    )
    expect(documents.controller.ownsHistory('undo', 'RP/a.json')).toBe(true)
    expect(documents.controller.ownsHistory('undo', 'RP/unrelated.json')).toBe(false)
    await documents.getResource('RP/b.json')!.commit('{"intervening":true}')
    expect(documents.controller.canUndo).toBe(false)
    await expect(documents.controller.undo()).rejects.toThrow('Document changed')
    expect(documents.getResource('RP/a.json')!.source.value).toBe('{"new":true}')
    expect(documents.getResource('RP/b.json')!.source.value).toBe('{"intervening":true}')
    documents.disposeActivation()
    scope.dispose()
  })
  it('preserves unsaved content and provides grouped undo/redo without writing disk', async () => {
    const { documents, commands, writeText, search, scope } = setup()
    documents.openInBackground({ path: 'RP/a.json', content: '{"old":true}', preview: false })
    await documents.getResource('RP/a.json')!.flush()
    await documents.getResource('RP/a.json')!.commit('{"old":true,"unsaved":123}')
    await commands.onProjectReplace(query, 'new', ['RP/a.json', 'RP/b.json'])
    expect(commands.searchError()).toBeNull()
    expect(search.planReplace.mock.calls[0]![2][0]!.source).toContain('unsaved')
    expect(documents.getResource('RP/a.json')!.source.value).toBe('{"new":true,"unsaved":123}')
    expect(documents.getResource('RP/b.json')!.source.value).toBe('{"new":true}')
    expect(documents.dirtyCount()).toBe(2)
    expect(documents.tabs()).toHaveLength(0)
    expect(writeText).not.toHaveBeenCalled()
    await documents.controller.undo()
    expect(documents.getResource('RP/a.json')!.source.value).toBe('{"old":true,"unsaved":123}')
    expect(documents.getResource('RP/b.json')!.source.value).toBe('{"old":true}')
    expect(documents.getResource('RP/a.json')!.dirty.value).toBe(true)
    expect(documents.getResource('RP/b.json')!.dirty.value).toBe(false)
    await documents.controller.redo()
    expect(documents.getResource('RP/a.json')!.source.value).toBe('{"new":true,"unsaved":123}')
    documents.disposeActivation()
    scope.dispose()
  })

  it('rejects the entire stale plan without altering another file', async () => {
    const { documents, commands, search, writeText, scope } = setup()
    const original = search.planReplace.getMockImplementation()!
    search.planReplace.mockImplementationOnce(async (...args) => {
      const plan = await original(...args)
      await documents.getResource('RP/b.json')!.commit('{"newerEdit":true}')
      return plan
    })
    await commands.onProjectReplace(query, 'new', ['RP/a.json', 'RP/b.json'])
    expect(commands.searchError()).toContain('Document changed')
    expect(documents.getResource('RP/a.json')!.source.value).toBe('{"old":true}')
    expect(documents.getResource('RP/b.json')!.source.value).toBe('{"newerEdit":true}')
    expect(documents.controller.canUndo).toBe(false)
    expect(writeText).not.toHaveBeenCalled()
    documents.disposeActivation()
    scope.dispose()
  })

  it('rejects a plan after the project closes', async () => {
    const { documents, commands, search, scope } = setup()
    const original = search.planReplace.getMockImplementation()!
    let clearing: Promise<void> | undefined
    search.planReplace.mockImplementationOnce(async (...args) => {
      const plan = await original(...args)
      clearing = documents.disposeActivation()
      return plan
    })
    await commands.onProjectReplace(query, 'new', ['RP/a.json'])
    await clearing
    // Activation reset invalidates the in-flight command; do not keep a stale
    // error for a workspace that no longer owns the documents.
    expect(documents.resources.documents()).toHaveLength(0)
    expect(documents.controller.canUndo).toBe(false)
    scope.dispose()
  })
})

it('reuses the project search handle and releases it when the project changes', async () => {
  const { commands, opened, search, scope } = setup()
  const before = vi.mocked(createProjectSearch).mock.calls.length
  await commands.onProjectSearch(query)
  await commands.onProjectSearch(query)
  expect(vi.mocked(createProjectSearch).mock.calls.length - before).toBe(1)
  opened.select(() => ({ ...opened.projectNow(), id: 'next-project' }))
  await vi.waitFor(() => expect(search.dispose).toHaveBeenCalledOnce())
  scope.dispose()
  expect(search.dispose).toHaveBeenCalledOnce()
})

it('discards a delayed project search after the same project resets its document activation', async () => {
  const f = setup()
  let finish!: (matches: never[]) => void
  f.search.find.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const pending = f.commands.onProjectSearch(query)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  f.documents.disposeActivation()
  await whenSettled()
  expect(f.commands.searchLoading()).toBe(false)
  finish([{ path: 'RP/retired.json' }] as never[])
  await pending
  expect(f.commands.searchMatches()).toEqual([])
  expect(f.commands.searchError()).toBeNull()
  f.scope.dispose()
})

function searchPanel(f: ReturnType<typeof setup>) {
  const host = f.scope.run(() =>
    useIdeSidebarHost({
      requests: useSidebarRequests(() => {}),
      project: f.opened.project,
      projectNow: f.opened.projectNow,
      subscribeProjectChange: f.opened.subscribeProjectChange,
      lifetime: createProjectLifetime(f.opened as never, f.documents),
      documents: f.documents,
      searchLoading: f.commands.searchLoading,
      searchError: f.commands.searchError,
      searchMatches: f.commands.searchMatches,
      clearSearch: f.commands.clearProjectSearch,
      find: f.commands.onProjectSearch,
      replace: f.commands.onProjectReplace
    } as never)
  )!
  return f.scope.run(() => createSearch({ host, toast: f.toast }))!
}

const shown = (panel: ReturnType<typeof searchPanel>) => ({
  ...panel.settings,
  searched: panel.searched(),
  loading: panel.loading(),
  error: panel.error(),
  rows: panel.rows()
})

it.each(['resolve', 'reject'] as const)(
  'keeps Search cleared after its pending query later %ss',
  async outcome => {
    const f = setup()
    let finish!: (matches: never[]) => void
    let fail!: (reason: Error) => void
    f.search.find.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve
          fail = reject
        })
    )
    const panel = searchPanel(f)
    try {
      panel.update({ query: 'old' })
      panel.search()
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      panel.clear()
      await whenSettled()
      expect(shown(panel)).toMatchObject({
        query: '',
        searched: false,
        loading: false,
        error: null,
        rows: []
      })
      if (outcome === 'resolve')
        finish([
          { path: 'RP/old.json', line: 1, column: 1, endColumn: 4, preview: 'old content' }
        ] as never[])
      else fail(new Error('Old search failed'))
      await Promise.resolve()
      await whenSettled()
      expect(shown(panel)).toMatchObject({
        query: '',
        searched: false,
        loading: false,
        error: null,
        rows: []
      })
      // Search and Agent share the handle; clearing one request must not dispose it.
      expect(f.search.dispose).not.toHaveBeenCalled()
      await f.commands.findProjectMatches(query)
      expect(f.search.find).toHaveBeenLastCalledWith(query)
    } finally {
      f.scope.dispose()
      await f.documents.dispose()
    }
  }
)

it('keeps a new Search pending when Clear and a new query arrive before publication', async () => {
  const f = setup()
  let finishOld!: (matches: never[]) => void
  let finishNew!: (matches: never[]) => void
  f.search.find
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishOld = resolve
        })
    )
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishNew = resolve
        })
    )
  const panel = searchPanel(f)
  try {
    panel.update({ query: 'old' })
    panel.search()
    await vi.waitFor(() => expect(finishOld).toBeTypeOf('function'))
    panel.clear()
    panel.update({ query: 'latest' })
    panel.search()
    await vi.waitFor(() => expect(finishNew).toBeTypeOf('function'))
    finishOld([{ path: 'RP/old.json' }] as never[])
    await Promise.resolve()
    await whenSettled()
    expect(shown(panel)).toMatchObject({
      query: 'latest',
      searched: true,
      loading: true,
      error: null,
      rows: []
    })
    finishNew([
      { path: 'RP/latest.json', line: 1, column: 1, endColumn: 7, preview: 'latest content' }
    ] as never[])
    await vi.waitFor(() => expect(panel.loading()).toBe(false))
    expect(panel.rows().map(row => row.key)).toEqual([
      'f:RP/latest.json',
      'm:RP/latest.json\u00001\u00001'
    ])
  } finally {
    f.scope.dispose()
    await f.documents.dispose()
  }
})

it('clears publication without rolling back an admitted replacement or showing stale success', async () => {
  const f = setup()
  const replace = f.documents.controller.replace.bind(f.documents.controller)
  let release!: () => void
  const completion = new Promise<void>(resolve => {
    release = resolve
  })
  let admitted = false
  vi.spyOn(f.documents.controller, 'replace').mockImplementation(async (...args) => {
    const count = await replace(...args)
    admitted = true
    await completion
    return count
  })
  const replacing = f.commands.onProjectReplace(query, 'new', ['RP/a.json'])
  try {
    await vi.waitFor(() => expect(admitted).toBe(true))
    f.commands.clearProjectSearch()
    release()
    await replacing
    const resource = f.documents.getResource('RP/a.json')!
    expect(resource.source.value).toBe('{"new":true}')
    expect(resource.snapshot().dirty).toBe(true)
    expect(f.commands.searchLoading()).toBe(false)
    expect(f.commands.searchMatches()).toEqual([])
    expect(f.search.find).not.toHaveBeenCalled()
    expect(f.toast.add).not.toHaveBeenCalled()
  } finally {
    release()
    await replacing
    f.scope.dispose()
    await f.documents.dispose()
  }
})

it('keeps accepted results and responsive controls while the next native Search read is pending, then exposes failure and retry', async () => {
  const f = setup()
  const accepted = [
    { path: 'RP/old.json', line: 1, column: 1, endColumn: 4, preview: 'old content' }
  ]
  f.search.find.mockResolvedValueOnce(accepted as never[])
  const panel = searchPanel(f)
  try {
    await f.commands.onProjectSearch(query)
    expect(f.commands.searchMatches()).toBe(accepted)
    let reject!: (cause: Error) => void
    f.search.find.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail
        })
    )
    panel.update({ query: 'next' })
    panel.search()
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'))
    // A deferred read keeps both the prior result and independently committed
    // search controls available instead of holding the whole sidebar update.
    panel.update({ replacement: 'editable while searching', showReplace: true })
    await whenSettled()
    expect(shown(panel)).toMatchObject({
      query: 'next',
      replacement: 'editable while searching',
      showReplace: true,
      loading: true,
      error: null
    })
    expect(f.commands.searchMatches()).toBe(accepted)
    reject(new Error('Search index unavailable'))
    await vi.waitFor(() => expect(panel.error()).toBe('Search index unavailable'))
    expect(shown(panel)).toMatchObject({ loading: false, rows: [] })
    const recovered = [
      { path: 'RP/next.json', line: 1, column: 1, endColumn: 5, preview: 'next content' }
    ]
    f.search.find.mockResolvedValueOnce(recovered as never[])
    panel.search()
    await vi.waitFor(() => expect(f.commands.searchMatches()).toBe(recovered))
    expect(shown(panel)).toMatchObject({ loading: false, error: null, query: 'next' })
  } finally {
    f.scope.dispose()
    await f.documents.dispose()
  }
})

it('retires the native Search read and settles its caller when the command owner is disposed', async () => {
  const f = setup()
  let reject!: (cause: Error) => void
  f.search.find.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail
      })
  )
  const pending = f.commands.onProjectSearch(query)
  try {
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'))
    expect(f.commands.searchLoading()).toBe(true)
    f.scope.dispose()
    await pending
    expect(f.commands.searchLoading()).toBe(false)
    expect(f.commands.searchMatches()).toEqual([])
    reject(new Error('Late read failure after disposal'))
    await Promise.resolve()
    expect(f.commands.searchError()).toBeNull()
    expect(f.toast.add).not.toHaveBeenCalled()
  } finally {
    f.scope.dispose()
    await f.documents.dispose()
  }
})

it('retains accepted Search rows during an explicit replacement and keeps replacement failure separate from the read graph', async () => {
  const f = setup()
  const accepted = [
    { path: 'RP/a.json', line: 1, column: 3, endColumn: 6, preview: '{"old":true}' }
  ]
  f.search.find.mockResolvedValueOnce(accepted as never[])
  try {
    await f.commands.onProjectSearch(query)
    let reject!: (cause: Error) => void
    f.search.planReplace.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail
        })
    )
    const replacing = f.commands.onProjectReplace(query, 'new', ['RP/a.json'])
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'))
    expect(f.commands.searchLoading()).toBe(true)
    expect(f.commands.searchMatches()).toBe(accepted)
    reject(new Error('Replacement could not be planned'))
    await replacing
    expect(f.commands.searchLoading()).toBe(false)
    expect(f.commands.searchError()).toBe('Replacement could not be planned')
    expect(f.commands.searchMatches()).toBe(accepted)
    expect(f.documents.controller.canUndo).toBe(false)
    expect(f.writeText).not.toHaveBeenCalled()
  } finally {
    f.scope.dispose()
    await f.documents.dispose()
  }
})

it('does not start an Agent search after its delayed handle belongs to a retired source owner', async () => {
  const { commands, documents, search, scope } = setup()
  let finish!: (value: typeof search) => void
  vi.mocked(createProjectSearch).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const finding = commands.findProjectMatches(query)
  const rejected = expect(finding).rejects.toThrow('stale')
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  documents.startProject(null)
  finish(search)
  await rejected
  expect(search.find).not.toHaveBeenCalled()
  scope.dispose()
  await documents.dispose()
})

it('supersedes sidebar queries while keeping Agent queries independent', async () => {
  const f = setup()
  await f.commands.onProjectSearch(query)
  expect(f.search.find).toHaveBeenNthCalledWith(1, query, { supersede: true })
  await f.commands.findProjectMatches(query)
  expect(f.search.find).toHaveBeenNthCalledWith(2, query)
  f.scope.dispose()
})

it('ignores an obsolete search cancellation after the newest query completes', async () => {
  const f = setup()
  let cancel!: (reason: Error) => void
  f.search.find.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        cancel = reject
      })
  )
  const older = f.commands.onProjectSearch(query)
  await vi.waitFor(() => expect(cancel).toBeTypeOf('function'))
  await f.commands.onProjectSearch({ ...query, pattern: 'latest' })
  cancel(Object.assign(new Error('search was superseded'), { code: 'cancelled' }))
  await older
  expect(f.commands.searchError()).toBeNull()
  expect(f.commands.searchLoading()).toBe(false)
  f.scope.dispose()
})

it('skips an obsolete sidebar query after its delayed search handle opens', async () => {
  const f = setup()
  let finish!: (search: typeof f.search) => void
  vi.mocked(createProjectSearch).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const older = f.commands.onProjectSearch(query)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const latest = { ...query, pattern: 'latest' }
  const newest = f.commands.onProjectSearch(latest)
  finish(f.search)
  await Promise.all([older, newest])
  expect(f.search.find).toHaveBeenCalledTimes(1)
  expect(f.search.find).toHaveBeenCalledWith(latest, { supersede: true })
  expect(f.commands.searchError()).toBeNull()
  expect(f.commands.searchLoading()).toBe(false)
  f.scope.dispose()
})
