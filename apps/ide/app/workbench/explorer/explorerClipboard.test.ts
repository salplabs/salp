import { describe, expect, it } from 'vitest'
import { copyName, nextAvailableCopyPath, targetDirectoryFor } from './explorerClipboard'

describe('explorer clipboard paths', () => {
  it('preserves file extensions when generating duplicate names', () => {
    expect(copyName('BP/entities/cow.json', 'file', 1)).toBe('cow copy.json')
    expect(copyName('BP/entities/cow.json', 'file', 2)).toBe('cow copy 2.json')
    expect(copyName('BP/entities/cow', 'file', 1)).toBe('cow copy')
    expect(copyName('BP/entities', 'directory', 1)).toBe('entities copy')
  })

  it('finds the first available collision-free destination', async () => {
    const existing = new Set(['BP/cow.json', 'BP/cow copy.json', 'BP/cow copy 2.json'])
    await expect(
      nextAvailableCopyPath('BP/cow.json', 'BP', 'file', async path => existing.has(path))
    ).resolves.toBe('BP/cow copy 3.json')
  })

  it('resolves file targets to their parent', () => {
    expect(targetDirectoryFor('BP/entities', 'directory')).toBe('BP/entities')
    expect(targetDirectoryFor('BP/entities/cow.json', 'file')).toBe('BP/entities')
  })
})
