import { describe, expect, it } from 'vitest'
import { gitFileStatus as status } from '../../../test/gitFileStatus'
import {
  ancestorPaths,
  buildPathTree,
  compactDirectoryChain,
  filterPaths,
  gitDecorationFor,
  indexGitDecorations,
  lookupGitDecoration,
  matchRanges,
  renamedFileName,
  validateEntryName
} from './fileTree'

describe('fileTree', () => {
  it('lists ancestors shallow first', () => {
    expect(ancestorPaths('BP/entities/cow.json')).toEqual(['BP', 'BP/entities'])
    expect(ancestorPaths('manifest.json')).toEqual([])
  })

  it('builds a sorted tree with folders first and natural order', () => {
    const tree = buildPathTree(['BP/entity10.json', 'BP/entity2.json', 'BP/a/x.json', 'readme.md'])
    expect(tree.get('')!.map(entry => entry.name)).toEqual(['BP', 'readme.md'])
    expect(tree.get('BP')!.map(entry => entry.name)).toEqual(['a', 'entity2.json', 'entity10.json'])
  })

  it('preserves Map insertion order while sharing already-built ancestor chains', () => {
    const paths = [
      'c/z.json',
      'a/shared/entity10.json',
      'a/shared/entity2.json',
      'b/m.json',
      'c/a.json',
      'a/shared/entity2.json'
    ]
    const tree = buildPathTree(paths)
    expect([...tree.keys()]).toEqual(['', 'c', 'a', 'a/shared', 'b'])
    expect(tree.get('')!.map(entry => [entry.path, entry.kind])).toEqual([
      ['a', 'directory'],
      ['b', 'directory'],
      ['c', 'directory']
    ])
    expect(tree.get('c')!.map(entry => entry.path)).toEqual(['c/a.json', 'c/z.json'])
    expect(tree.get('a/shared')!.map(entry => entry.name)).toEqual([
      'entity2.json',
      'entity2.json',
      'entity10.json'
    ])
  })

  it('builds missing branches from one-pass iterables without losing Unicode paths', () => {
    function* paths() {
      yield 'BP/Świat/😀/nested/entity10.json'
      yield 'BP/Świat/😀/entity2.json'
      yield 'BP/Świat/other/entity1.json'
    }
    const tree = buildPathTree(paths())
    expect([...tree.keys()]).toEqual([
      '',
      'BP',
      'BP/Świat',
      'BP/Świat/😀',
      'BP/Świat/😀/nested',
      'BP/Świat/other'
    ])
    expect(tree.get('BP/Świat/😀')!.map(entry => [entry.name, entry.kind])).toEqual([
      ['nested', 'directory'],
      ['entity2.json', 'file']
    ])
    expect(tree.get('BP/Świat/other')![0]!.path).toBe('BP/Świat/other/entity1.json')
  })

  it('compacts single-child folder chains', () => {
    const tree = buildPathTree([
      'RP/textures/blocks/stone.png',
      'RP/textures/blocks/dirt.png',
      'RP/manifest.json'
    ])
    const textures = tree.get('RP')!.find(entry => entry.name === 'textures')!
    expect(compactDirectoryChain(tree, textures)).toEqual({
      label: 'textures/blocks',
      path: 'RP/textures/blocks'
    })
  })

  it('finds case-insensitive match ranges and filters paths', () => {
    expect(matchRanges('Cow.Cow.json', 'cow')).toEqual([
      [0, 3],
      [4, 7]
    ])
    expect(filterPaths(['BP/cow.json', 'RP/pig.png', 'BP/Cow/x.json'], 'cow')).toEqual([
      'BP/cow.json',
      'BP/Cow/x.json'
    ])
    expect(filterPaths(['a'], '  ')).toEqual([])
  })

  it('decorates files and propagates the strongest tone to folders', () => {
    expect(gitDecorationFor(status('a', { untracked: true })).letter).toBe('U')
    expect(gitDecorationFor(status('a', { indexStatus: 'A', worktreeStatus: ' ' })).letter).toBe(
      'A'
    )
    const index = indexGitDecorations([
      status('BP/a.json', { untracked: true }),
      status('BP/b.json'),
      status('RP/new/', { directory: true, untracked: true })
    ])
    expect(lookupGitDecoration(index, 'BP', 'directory')?.tone).toBe('modified')
    expect(lookupGitDecoration(index, 'BP/a.json', 'file')?.letter).toBe('U')
    expect(lookupGitDecoration(index, 'RP/new/deep/c.json', 'file')?.letter).toBe('U')
    expect(lookupGitDecoration(index, 'RP/other.json', 'file')).toBeUndefined()
  })

  it('drops the old extension left behind a full name typed into the rename field', () => {
    expect(renamedFileName('new.png.png', 'old.png')).toBe('new.png')
    expect(renamedFileName('new.particle.json.json', 'old.particle.json')).toBe('new.particle.json')
    expect(renamedFileName('new.PNG.png', 'old.png')).toBe('new.PNG')
    expect(renamedFileName(' new.png.png ', 'old.png')).toBe('new.png')
    expect(renamedFileName('new.tga', 'old.png')).toBe('new.tga')
    expect(renamedFileName('new.png.png', 'old.png.png')).toBe('new.png.png')
    expect(renamedFileName('new', 'LICENSE')).toBe('new')
  })

  it('validates inline file names', () => {
    expect(validateEntryName('', [])?.severity).toBe('error')
    expect(validateEntryName('cow.json', ['Cow.json'])?.severity).toBe('error')
    expect(validateEntryName('cow.json', ['cow.json'], 'cow.json')).toBeNull()
    expect(validateEntryName('a/../b', [])?.severity).toBe('error')
    expect(validateEntryName('entities/cow.json', ['entities'])).toBeNull()
    expect(validateEntryName(' cow.json', [])?.severity).toBe('warning')
    // Names Windows cannot store, in any segment.
    expect(validateEntryName('con.json', [])?.text).toContain('reserved by Windows')
    expect(validateEntryName('entities/NUL/cow.json', [])?.severity).toBe('error')
    expect(validateEntryName('notes.', [])?.severity).toBe('error')
  })
})
