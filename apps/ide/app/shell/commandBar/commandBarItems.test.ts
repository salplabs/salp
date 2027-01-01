import { createTestActionRegistry } from '../../../test/actionRegistry'
import { describe, expect, it } from 'vitest'
import {
  commandBarFiles,
  commandBarResults,
  joinResults,
  resolveCommandBarItems
} from './commandBarItems'
import { commandBarScope, commandBarSearchText, highlightSegments } from './commandBarText'
import { createFileSearch } from './fileSearch'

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

describe('commandBarResults', () => {
  it('shows symbols and actions as rows and finds what a row stands for', () => {
    const registry = createTestActionRegistry()
    registry.register({
      id: 'work.build',
      title: 'Build project',
      category: 'Project',
      defaultKeybind: { key: 'b', primary: true },
      run: () => {}
    })
    const action = registry.match('build', { hasProject: true, dirtyCount: 0 })[0]!.action
    const symbol = { name: 'demo:zombie', path: 'BP/a.json', line: 4, column: 1, detail: 'entity' }
    const results = commandBarResults({
      items: [
        { kind: 'symbol', symbol },
        { kind: 'action', action, keybind: { key: 'b', primary: true } }
      ],
      resolveAction: action => ({ title: String(action.title), disabled: true }),
      keybindParts: () => ['⌘', 'B']
    })
    expect(results).toHaveLength(2)
    expect(results.at(0)).toEqual({
      id: 'symbol:BP/a.json:4:demo:zombie:0',
      label: 'demo:zombie',
      suffix: 'entity',
      description: 'BP/a.json:4',
      icon: 'i-lucide-braces',
      kbds: [],
      disabled: false
    })
    expect(results.at(1)).toEqual({
      id: 'action:work.build',
      label: 'Build project',
      prefix: 'Project:',
      icon: 'i-lucide-zap',
      kbds: ['⌘', 'B'],
      disabled: true
    })
    expect(results.entry('symbol:BP/a.json:4:demo:zombie:0')).toEqual({ kind: 'symbol', symbol })
    expect(results.entry('action:other')).toBeUndefined()
  })
})

describe('Quick Open files', () => {
  const project = createFileSearch(['BP/entities/cow.json', 'BP/entities/pig.json', 'cow.png'])

  it('creates only the rows that someone looks at', () => {
    const results = commandBarFiles(project, 'cow')
    expect(results).toHaveLength(2)
    expect(results.at(0)).toEqual({
      id: 'file:BP/entities/cow.json',
      label: 'cow.json',
      description: 'BP/entities',
      icon: 'i-lucide-file',
      kbds: [],
      disabled: false,
      filePath: 'BP/entities/cow.json'
    })
    expect(results.at(1)?.description).toBeUndefined()
    expect(results.at(2)).toBeUndefined()
    expect(results.entry('file:cow.png')).toEqual({
      kind: 'file',
      path: 'cow.png',
      label: 'cow.png'
    })
    expect(results.entry('file:BP/entities/pig.json')).toBeUndefined()
  })

  it('lists several sources one after another', () => {
    const vanilla = commandBarFiles(createFileSearch(['v/cow.json']), 'cow', item => ({
      ...item,
      icon: 'i-mdi-minecraft'
    }))
    const results = joinResults(commandBarFiles(project, 'cow'), vanilla)
    expect(results).toHaveLength(3)
    expect(results.at(1)?.id).toBe('file:cow.png')
    expect(results.at(2)).toMatchObject({ id: 'file:v/cow.json', icon: 'i-mdi-minecraft' })
    expect(results.at(3)).toBeUndefined()
    expect(results.entry('file:v/cow.json')).toMatchObject({ path: 'v/cow.json' })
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
