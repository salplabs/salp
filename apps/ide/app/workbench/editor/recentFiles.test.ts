import { beforeEach, describe, expect, it } from 'vitest'
import { flush } from '@solidjs/signals'
import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import type { PersistentStorage } from '~/shared/persistentStorage'
import { RecentFiles } from './recentFiles'

describe('RecentFiles', () => {
  const entries = new Map<string, string>()
  const storage: PersistentStorage = {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => void entries.set(key, value),
    removeItem: key => void entries.delete(key)
  }
  beforeEach(() => entries.clear())
  const open = (key = 'opfs:ruby') => {
    const files = new RecentFiles(storage)
    files.openProject(key)
    return files
  }
  const stored = (key?: string) => {
    const files = open(key)
    flush()
    return files.paths()
  }

  it('keeps the last five files of each project, newest first', () => {
    const files = open()
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'c']) files.add(`BP/${name}.json`)
    expect(stored()).toEqual(['c', 'f', 'e', 'd', 'b'].map(name => `BP/${name}.json`))
    expect(stored('opfs:other')).toEqual([])
  })

  it('follows moved files and forgets deleted ones', () => {
    const files = open()
    for (const path of ['BP/items/a.json', 'BP/b.json', 'RP/c.json']) files.add(path)
    files.move(new WorkspaceMove('BP/items', 'BP/tools', [['BP/b.json', 'BP/d.json']]))
    files.remove('RP')
    expect(stored()).toEqual(['BP/d.json', 'BP/tools/a.json'])
  })

  it('stores nothing without a project and ignores damaged entries', () => {
    const files = new RecentFiles(storage)
    files.add('loose.json')
    expect(entries.size).toBe(0)
    entries.set('salp.recentFiles.opfs:ruby', '{')
    expect(stored()).toEqual([])
  })
})
