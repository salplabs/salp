import { createTestActionRegistry } from '../../test/actionRegistry'
import { describe, expect, it } from 'vitest'
import {
  commandBarFileGroups,
  commandBarGroups,
  commandBarScope,
  commandBarSearchText,
  createCommandBarFileIndex,
  highlightSegments,
  resolveCommandBarItems,
  type CommandBarFile
} from './commandBarItems'

describe('resolveCommandBarItems', () => {
  it('keeps actions out of Quick Open', () => {
    const registry = createTestActionRegistry()
    registry.register({ id: 'work.build', title: 'Build project', run: () => {} })

    expect(
      resolveCommandBarItems({
        mode: 'quickOpen',
        query: 'build',
        registry,
        hasProject: true,
        dirtyCount: 0
      })
    ).toEqual([])
  })

  it('keeps actions available in Command Palette', () => {
    const registry = createTestActionRegistry()
    registry.register({ id: 'work.build', title: 'Build project', run: () => {} })

    expect(
      resolveCommandBarItems({
        mode: 'commands',
        query: 'build',
        registry,
        hasProject: true,
        dirtyCount: 0
      }).map(item => item.kind)
    ).toEqual(['action'])
  })

  it('shows server workspace symbols for # queries in Quick Open', () => {
    const registry = createTestActionRegistry()
    const symbol = { name: 'demo:zombie', path: 'BP/entities/zombie.json', line: 4, column: 20 }
    const resolve = (query: string, mode: 'quickOpen' | 'commands' = 'quickOpen') =>
      resolveCommandBarItems({
        mode,
        query,
        registry,
        hasProject: true,
        dirtyCount: 0,
        symbols: [],
        workspaceSymbols: [symbol]
      })
    expect(resolve('#zom')).toEqual([{ kind: 'symbol', symbol }])
    expect(resolve(' # ')).toEqual([{ kind: 'symbol', symbol }])
    expect(resolve('#zom', 'commands').every(item => item.kind === 'action')).toBe(true)
    expect(resolve('zom')).toEqual([])
  })
})

describe('resolveCommandBarItems without caps', () => {
  it('returns every matching action so the virtualized list can reach them', () => {
    const registry = createTestActionRegistry()
    for (let i = 0; i < 150; i++)
      registry.register({ id: `work.a${i}`, title: `Action ${i}`, run: () => {} })
    const base = { registry, hasProject: true, dirtyCount: 0 }
    expect(resolveCommandBarItems({ ...base, mode: 'commands', query: '' })).toHaveLength(150)
  })

  it('switches Quick Open to commands with a > prefix', () => {
    const registry = createTestActionRegistry()
    registry.register({ id: 'work.build', title: 'Build project', run: () => {} })
    expect(
      resolveCommandBarItems({
        mode: 'quickOpen',
        query: '> build',
        registry,
        hasProject: true,
        dirtyCount: 0
      }).map(item => item.kind)
    ).toEqual(['action'])
  })
})

describe('commandBarScope', () => {
  it('derives the result source from mode and prefix', () => {
    expect(commandBarScope('quickOpen', 'zombie')).toBe('files')
    expect(commandBarScope('quickOpen', ' @ name')).toBe('symbols')
    expect(commandBarScope('quickOpen', '#demo')).toBe('workspaceSymbols')
    expect(commandBarScope('quickOpen', '.demo')).toBe('features')
    expect(commandBarScope('quickOpen', '>build')).toBe('commands')
    expect(commandBarScope('commands', '@build')).toBe('commands')
    expect(commandBarSearchText('symbols', '@ name ')).toBe('name')
    expect(commandBarSearchText('commands', '> build')).toBe('build')
  })
})

describe('commandBarGroups', () => {
  it('maps symbols and actions into one unfiltered palette group', () => {
    const registry = createTestActionRegistry()
    registry.register({
      id: 'work.build',
      title: 'Build project',
      category: 'Project',
      defaultKeybind: { key: 'b', primary: true },
      run: () => {}
    })
    const action = registry.match('build', { hasProject: true, dirtyCount: 0 })[0]!.action
    const groups = commandBarGroups({
      scope: 'symbols',
      items: [
        {
          kind: 'symbol',
          symbol: { name: 'demo:zombie', path: 'BP/a.json', line: 4, column: 1, detail: 'entity' }
        },
        { kind: 'action', action, keybind: { key: 'b', primary: true } }
      ],
      resolveAction: a => ({ title: String(a.title) }),
      keybindParts: () => ['⌘', 'B']
    })
    expect(groups).toHaveLength(1)
    expect(groups[0]!.ignoreFilter).toBe(true)
    expect(groups[0]!.items.map(({ entry: _entry, ...rest }) => rest)).toEqual([
      {
        id: 'symbol:BP/a.json:4:demo:zombie:0',
        label: 'demo:zombie',
        suffix: 'entity',
        description: 'BP/a.json:4',
        icon: 'i-lucide-braces'
      },
      {
        id: 'action:work.build',
        label: 'Build project',
        prefix: 'Project:',
        icon: 'i-lucide-zap',
        kbds: ['⌘', 'B']
      }
    ])
  })

  it('returns no groups for empty results', () => {
    expect(
      commandBarGroups({ scope: 'commands', items: [], resolveAction: () => ({ title: '' }) })
    ).toEqual([])
  })
})

describe('indexed Quick Open files', () => {
  it('retains every matching row and its metadata while filtering paths and labels', () => {
    const files: CommandBarFile[] = Array.from({ length: 10_000 }, (_, i) => ({
      path: `BP/entities/entity${i}.json`
    }))
    files.push({ path: 'manifest.json', label: 'Pack Manifest' })
    const index = createCommandBarFileIndex(files)
    const all = commandBarFileGroups(index, '')[0]!.items
    expect(all).toHaveLength(10_001)
    expect(all[0]).toMatchObject({
      id: 'file:BP/entities/entity0.json',
      label: 'entity0.json',
      description: 'BP/entities',
      icon: 'i-lucide-file'
    })
    const matches = commandBarFileGroups(index, 'ENTITY999')[0]!.items
    expect(matches).toHaveLength(11)
    expect(matches[0]).toBe(all[999])
    expect(commandBarFileGroups(index, ' pack manifest ')[0]!.items[0]).toBe(all[10_000])
    expect(commandBarFileGroups(index, 'missing')).toEqual([])
  })

  it('does not reread or renormalize file metadata on each keystroke', () => {
    let reads = 0
    const files = Array.from({ length: 10_000 }, (_, i) => ({
      get path() {
        reads++
        return `BP/entities/entity${i}.json`
      },
      get label() {
        reads++
        return `Entity ${i}`
      }
    }))
    const index = createCommandBarFileIndex(files)
    reads = 0
    for (const query of ['e', 'en', 'ent', 'enti', 'entity']) commandBarFileGroups(index, query)
    expect(reads).toBe(0)
  })
})

describe('highlightSegments', () => {
  it('marks case-insensitive matches', () => {
    expect(highlightSegments('Zombie zom', 'zom')).toEqual([
      { text: 'Zom', match: true },
      { text: 'bie ', match: false },
      { text: 'zom', match: true }
    ])
    expect(highlightSegments('abc', '')).toEqual([{ text: 'abc', match: false }])
  })
})
