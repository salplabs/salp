import { createRoot, createSignal, flush } from '@solidjs/signals'
import { expect, it } from 'vite-plus/test'
import type { ProjectFileSystem } from '@salpland/ide-runtime/protocol'
import { useExplorerTree } from './useExplorerTree'

type Listing = Array<{ name: string; path: string; kind: 'file' | 'directory' }>

function fixture(initial: Record<string, Listing>) {
  const listings = new Map(Object.entries(initial))
  const fs = {
    list: async (path: string) => {
      const listing = listings.get(path)
      if (!listing) throw new Error(`No such directory: ${path}`)
      return listing
    }
  } as unknown as ProjectFileSystem
  const tree = createRoot(() =>
    useExplorerTree({
      fs: () => fs,
      projectKey: () => undefined,
      filterInput: createSignal(''),
      listProjectFiles: () => [],
      onError: () => {}
    })
  )
  const visible = () => {
    flush()
    return tree.rows().map(row => (row.type === 'entry' ? row.path : row.key))
  }
  return { listings, tree, visible }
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
  tree.remapExpanded('fx', 'art')
  await tree.refreshDirectories([''])
  expect(visible()).toEqual(['art', 'art/hot', 'art/hot/a.png'])
})
