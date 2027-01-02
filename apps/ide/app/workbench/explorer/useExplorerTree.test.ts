import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { createRoot, createSignal, flush } from '@solidjs/signals'
import { expect, it, vi } from 'vite-plus/test'
import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import { useExplorerTree } from './useExplorerTree'

type Listing = Array<{ name: string; path: string; kind: 'file' | 'directory' | 'Directory' }>

function fixture(initial: Record<string, Listing>, files: Record<string, string> = {}) {
  const listings = new Map(Object.entries(initial))
  const listed: string[] = []
  const fs = {
    readText: async (path: string) => {
      if (!(path in files)) throw new Error('Unreadable')
      return files[path]!
    },
    list: async (path: string) => {
      listed.push(path)
      const listing = listings.get(path)
      if (!listing) throw new Error(`No such directory: ${path}`)
      return listing
    }
  } as unknown as ProjectFileSystem
  const [filterInput, setFilterInput] = createSignal('')
  const tree = createRoot(() =>
    useExplorerTree({
      fs: () => fs,
      revisionNow: () => 1,
      projectKey: () => undefined,
      filterInput,
      setFilterInput,
      listProjectFiles: () => [],
      onError: () => {}
    })
  )
  const visible = () => {
    flush()
    return tree.rows().map(row => (row.type === 'entry' ? row.path : row.key))
  }
  return { listings, tree, visible, listed }
}

it('forgets a deleted folder so recreating it does not show the old contents', async () => {
  const { listings, tree, visible } = fixture({
    '': [{ name: 'entities', path: 'entities', kind: 'directory' }],
    entities: [
      { name: 'old.json', path: 'entities/old.json', kind: 'file' },
      { name: 'nested', path: 'entities/nested', kind: 'directory' }
    ],
    'entities/nested': [{ name: 'deep.json', path: 'entities/nested/deep.json', kind: 'file' }]
  })
  await tree.initialize()
  await tree.expand('entities')
  await tree.expand('entities/nested')
  expect(visible()).toEqual([
    'entities',
    'entities/nested',
    'entities/nested/deep.json',
    'entities/old.json'
  ])

  listings.set('', [])
  listings.delete('entities')
  listings.delete('entities/nested')
  await tree.refreshDirectories([''])
  expect(visible()).toEqual([])

  listings.set('', [{ name: 'entities', path: 'entities', kind: 'directory' }])
  listings.set('entities', [])
  await tree.refreshDirectories([''])
  expect(visible()).toEqual(['entities'])
  await tree.expand('entities')
  expect(visible()).toEqual(['entities'])
})

it('keeps a renamed folder open with its contents', async () => {
  const { listings, tree, visible } = fixture({
    '': [{ name: 'fx', path: 'fx', kind: 'directory' }],
    fx: [{ name: 'hot', path: 'fx/hot', kind: 'directory' }],
    'fx/hot': [{ name: 'a.png', path: 'fx/hot/a.png', kind: 'file' }]
  })
  await tree.initialize()
  await tree.expand('fx')
  await tree.expand('fx/hot')
  listings.set('', [{ name: 'art', path: 'art', kind: 'directory' }])
  tree.remapExpanded(new WorkspaceMove('fx', 'art'))
  await tree.refreshDirectories([''])
  expect(visible()).toEqual(['art', 'art/hot', 'art/hot/a.png'])
})

it.each(['directory', 'Directory'] as const)('shows every %s lazily at each depth', async kind => {
  const names = [
    'salp',
    'target',
    '.git',
    'node_modules',
    '.hidden',
    '._folder',
    '__MACOSX',
    '.DS_Store'
  ]
  const entries = (prefix: string): Listing => [
    ...names.map(name => ({ name, path: prefix + name, kind })),
    { name: '._file', path: prefix + '._file', kind: 'file' },
    { name: 'Thumbs.db', path: prefix + 'Thumbs.db', kind: 'file' },
    { name: '.gitignore', path: prefix + '.gitignore', kind: 'file' }
  ]
  const { tree, visible, listed } = fixture({ '': entries(''), salp: entries('salp/') })
  await tree.initialize()
  const expected = [...names, '.gitignore']
  expect(visible().sort()).toEqual([...expected].sort())
  expect(listed).toEqual([''])
  await tree.expand('salp')
  expect(visible().sort()).toEqual([...expected, ...expected.map(name => 'salp/' + name)].sort())
  expect(listed).toEqual(['', 'salp'])
})

it('dims ignored folders and files lazily, honoring nested rules, negations and refreshes', async () => {
  const files = { '.gitignore': '/target/\n*.tmp\n', 'BP/.gitignore': '!keep.tmp\nprivate/\n' }
  const listing = (parent: string, ...names: string[]): Listing =>
    names.map(value => {
      const name = value.replace(/\/$/, '')
      return { name, path: parent + name, kind: value.endsWith('/') ? 'directory' : 'file' }
    })
  const { tree, visible, listed } = fixture(
    {
      '': listing('', '.gitignore', 'target/', 'BP/'),
      target: listing('target/', 'out.json'),
      BP: listing('BP/', '.gitignore', 'target/', 'keep.tmp', 'hide.tmp', 'private/'),
      'BP/private': listing('BP/private/', 'keep.tmp')
    },
    files
  )
  const dimmed = () => {
    flush()
    return tree
      .rows()
      .flatMap(row => (row.type === 'entry' && row.ignored ? [row.path] : []))
      .sort()
  }
  await tree.initialize()
  expect(dimmed()).toEqual(['target'])
  expect(listed).toEqual([''])
  await tree.expand('target')
  await tree.expand('BP')
  await tree.expand('BP/private')
  expect(visible()).toContain('BP/keep.tmp')
  expect(dimmed()).toEqual([
    'BP/hide.tmp',
    'BP/private',
    'BP/private/keep.tmp',
    'target',
    'target/out.json'
  ])
  files['.gitignore'] = ''
  await tree.refreshDirectories([''])
  expect(dimmed()).toEqual(['BP/private', 'BP/private/keep.tmp'])
})

it('waits for the newer listing of a folder before it says that the folder is open', async () => {
  const listings = [Promise.withResolvers<Listing>(), Promise.withResolvers<Listing>()]
  const file = { name: 'a.json', path: 'BP/a.json', kind: 'file' }
  const root = [{ name: 'BP', path: 'BP', kind: 'directory' }] as Listing
  let reads = 0
  const fs = {
    list: (path: string) => (path ? listings[reads++]!.promise : Promise.resolve(root))
  } as ProjectFileSystem
  const tree = createRoot(dispose => ({
    ...useExplorerTree({
      fs: () => fs,
      projectKey: () => undefined,
      filterInput: () => '',
      setFilterInput: () => {},
      listProjectFiles: () => [],
      onError: () => {}
    }),
    dispose
  }))
  try {
    await tree.initialize()
    const revealed = tree.expandAncestors('BP/a.json').then(() => {
      flush()
      return tree.rows().map(row => row.key)
    })
    const refreshed = tree.refresh()
    await vi.waitFor(() => expect(reads).toBe(2))
    listings[0]!.resolve([])
    await new Promise(resolve => setTimeout(resolve))
    listings[1]!.resolve([file] as Listing)
    expect(await revealed).toEqual(['BP', 'BP/a.json'])
    await refreshed
  } finally {
    tree.dispose()
  }
})

it('keeps the newer directory listing when an older refresh finishes last', async () => {
  const old = Promise.withResolvers<Listing>()
  const latest = [{ name: 'new.json', path: 'new.json', kind: 'file' }] as Listing
  let first = true
  const tree = createRoot(dispose => ({
    ...useExplorerTree({
      fs: () =>
        ({ list: () => (first ? old.promise : Promise.resolve(latest)) }) as ProjectFileSystem,
      projectKey: () => undefined,
      filterInput: () => '',
      setFilterInput: () => {},
      listProjectFiles: () => [],
      onError: () => {}
    }),
    dispose
  }))
  try {
    const earlier = tree.initialize()
    first = false
    await tree.refresh()
    old.resolve([])
    await earlier
    flush()
    expect(tree.rows().map(row => row.key)).toEqual(['new.json'])
  } finally {
    tree.dispose()
  }
})

it('skips folders read by a command only for the same file list revision', async () => {
  const { tree, listed, visible, listings } = fixture({
    '': [{ name: 'BP', path: 'BP', kind: 'directory' }],
    BP: []
  })
  await tree.initialize()
  await tree.expand('BP')
  listed.length = 0
  listings.set('BP', [{ name: 'added', path: 'BP/added', kind: 'file' }])
  await tree.refreshDirectories(['BP'])
  await tree.refresh(1)
  expect(listed).toEqual(['BP', ''])
  expect(visible()).toEqual(['BP', 'BP/added'])
  await tree.refreshDirectories(['BP'])
  listings.set('BP', [])
  await tree.refresh(2)
  expect(visible()).toEqual(['BP'])
})
