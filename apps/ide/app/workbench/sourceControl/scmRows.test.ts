import { describe, expect, it } from 'vitest'
import { gitFileStatus as entry } from '../../../test/gitFileStatus'
import { buildScmRows, scmEntriesUnder, sortScmEntries } from './scmRows'

describe('scmRows', () => {
  const groups = {
    merge: [],
    staged: [entry('BP/manifest.json', { staged: true, unstaged: false })],
    changes: [
      entry('RP/textures/blocks/a.png'),
      entry('RP/textures/blocks/b.png'),
      entry('config.json'),
      entry('BP/new/', { directory: true, untracked: true })
    ]
  }

  it('sorts numbers in paths by value', () => {
    const files = ['BP/a10.json', 'BP/a2.json', 'BP/']
    expect(sortScmEntries(files.map(path => entry(path))).map(({ path }) => path)).toEqual([
      'BP/',
      'BP/a2.json',
      'BP/a10.json'
    ])
  })

  it('lists files per group and hides empty groups', () => {
    const rows = buildScmRows(groups, { mode: 'list', collapsed: new Set() })
    expect(
      rows.filter(row => row.type === 'group').map(row => row.type === 'group' && row.label)
    ).toEqual(['Staged Changes', 'Changes'])
    expect(rows.filter(row => row.type === 'file')).toHaveLength(5)
  })

  it('nests files in compact folders in tree mode', () => {
    const rows = buildScmRows(groups, { mode: 'tree', collapsed: new Set() })
    const changes = rows.slice(
      rows.findIndex(row => row.type === 'group' && row.group === 'changes') + 1
    )
    expect(
      changes.map(row =>
        row.type === 'folder'
          ? `${row.depth}:${row.label}/`
          : row.type === 'file'
            ? `${row.depth}:${row.entry.path}`
            : row.key
      )
    ).toEqual([
      '1:BP/',
      '2:BP/new/',
      '1:RP/textures/blocks/',
      '2:RP/textures/blocks/a.png',
      '2:RP/textures/blocks/b.png',
      '1:config.json'
    ])
  })

  it('collapses groups and folders', () => {
    const rows = buildScmRows(groups, {
      mode: 'tree',
      collapsed: new Set(['staged:group', 'changes:folder:RP/textures/blocks'])
    })
    expect(rows.some(row => row.type === 'file' && row.entry.path === 'BP/manifest.json')).toBe(
      false
    )
    expect(rows.some(row => row.type === 'file' && row.entry.path.startsWith('RP/'))).toBe(false)
  })

  it('selects entries under a folder', () => {
    expect(scmEntriesUnder(groups.changes, 'RP').map(item => item.path)).toEqual([
      'RP/textures/blocks/a.png',
      'RP/textures/blocks/b.png'
    ])
  })
})
