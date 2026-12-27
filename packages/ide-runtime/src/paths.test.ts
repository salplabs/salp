import { describe, expect, it } from 'vite-plus/test'
import {
  joinProjectPath,
  moveTargetPath,
  normalizeProjectPath,
  parentProjectPath,
  splitProjectPath,
  isWindowsDeviceName,
  portableFolderName,
  windowsNameError
} from './paths'

describe('normalizeProjectPath', () => {
  it('normalizes separators and dots', () => {
    expect(normalizeProjectPath('BP\\entities\\./demo.json')).toBe('BP/entities/demo.json')
  })

  it('rejects parent traversal', () => {
    expect(() => normalizeProjectPath('../secret')).toThrow(/escapes/)
  })
})

describe('path helpers', () => {
  it('joins and splits', () => {
    expect(joinProjectPath('BP', 'entities', 'a.json')).toBe('BP/entities/a.json')
    expect(splitProjectPath('BP/entities')).toEqual(['BP', 'entities'])
    expect(parentProjectPath('BP/entities/a.json')).toBe('BP/entities')
  })

  it('detects descendants and move targets', () => {
    expect(moveTargetPath('BP/a.json', 'RP')).toBe('RP/a.json')
    expect(moveTargetPath('BP/a.json', 'BP')).toBe(null)
    expect(moveTargetPath('BP', 'BP/nested')).toBe(null)
    expect(moveTargetPath('BP/a.json', '')).toBe('a.json')
  })
})

describe('portable names', () => {
  it('matches Windows device names as salp_export does', () => {
    for (const name of [
      'CON',
      'nul.json',
      'com1 .log',
      'Lpt9.tar.gz',
      'aux',
      'COM¹.txt',
      'lpt²',
      'CoM³ .json'
    ])
      expect(isWindowsDeviceName(name), name).toBe(true)
    for (const name of ['console', 'com0', 'nul_', 'lpt10', 'com⁴', 'lpt¹a', 'con-fig.json'])
      expect(isWindowsDeviceName(name), name).toBe(false)
  })

  it('explains names Windows cannot store', () => {
    expect(windowsNameError('con.json')).toContain('reserved by Windows')
    expect(windowsNameError('notes.')).toContain('end with a dot')
    expect(windowsNameError('notes ')).toContain('end with a dot')
    expect(windowsNameError('notes.json')).toBeNull()
  })

  it('turns any archive name into one portable folder name', () => {
    expect(portableFolderName('CON', 'Imported project')).toBe('_CON')
    expect(portableFolderName('nul.pack', 'Imported project')).toBe('_nul.pack')
    expect(portableFolderName(' a<b>:c. ', 'Imported project')).toBe('a_b__c')
    expect(portableFolderName('...', 'Imported project')).toBe('Imported project')
  })
})
