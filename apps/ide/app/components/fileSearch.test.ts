import { describe, expect, it } from 'vitest'
import { createFileSearch } from './fileSearch'

const find = (search: ReturnType<typeof createFileSearch>, text: string) => [...search.find(text)]

describe('file search', () => {
  it('finds files by any part of their path or label, ignoring case', () => {
    const paths = Array.from({ length: 10_000 }, (_, index) => `BP/entities/entity${index}.json`)
    const search = createFileSearch(
      [...paths, 'manifest.json'],
      [...paths.map(() => ''), 'Pack Manifest']
    )
    expect(search.find('')).toHaveLength(10_001)
    expect(find(search, 'ENTITY999')).toEqual([
      999, 9990, 9991, 9992, 9993, 9994, 9995, 9996, 9997, 9998, 9999
    ])
    expect(find(search, ' pack manifest ')).toEqual([10_000])
    expect(find(search, 'missing')).toEqual([])
  })

  it('lists a file once and never matches across two files', () => {
    const search = createFileSearch(['a/a/a.json', 'b.json', 'a'])
    expect(find(search, 'a')).toEqual([0, 2])
    expect(find(search, 'json')).toEqual([0, 1])
    expect(find(search, 'jsonb')).toEqual([])
    expect(find(search, 'json b')).toEqual([])
    expect(find(createFileSearch([]), 'a')).toEqual([])
  })

  it('keeps earlier results when it searches again', () => {
    const search = createFileSearch(['cow.json', 'pig.json'])
    const cows = search.find('cow')
    search.find('pig')
    expect([...cows]).toEqual([0])
  })

  it('finds files after a name that is longer in lowercase', () => {
    const search = createFileSearch(['İİİ.json', 'cow.json', 'pig.json'], ['İ', '', 'Pig'])
    expect(find(search, 'cow')).toEqual([1])
    expect(find(search, 'pig')).toEqual([2])
  })
})
