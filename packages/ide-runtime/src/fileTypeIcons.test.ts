import { describe, expect, it } from 'vite-plus/test'
import {
  toIconName,
  packTypeForPath,
  resolveFileIcon,
  fileImportDirectory,
  fileTypeIcon
} from './fileTypeIcons'

describe('toIconName', () => {
  it('maps mdi bridge names to Iconify ids', () => {
    expect(toIconName('mdi-cube-outline')).toBe('i-mdi-cube-outline')
    expect(toIconName('i-lucide-file')).toBe('i-lucide-file')
    expect(toIconName('mdi:home')).toBe('i-mdi-home')
  })
})

describe('fileTypeIcon', () => {
  it('names a file type by its catalog icon', () => {
    expect(fileTypeIcon('attachable')).toBe('i-mdi-hat-fedora')
    expect(fileTypeIcon('block')).toBe('i-mdi-cube-outline')
    expect(fileTypeIcon('no-such-type')).toBe('i-mdi-file-outline')
  })
})

describe('resolveFileIcon', () => {
  const roots = { behaviorPack: 'BP', resourcePack: 'RP' }

  it('resolves entity icons and BP color', () => {
    const appearance = resolveFileIcon('BP/entities/cow.json', roots, 'entity')
    expect(appearance.icon).toBe('i-mdi-minecraft')
    expect(appearance.color).toBe('#ff5252')
    expect(appearance.fileTypeId).toBe('entity')
  })

  it('resolves texture icons and RP color', () => {
    const appearance = resolveFileIcon('RP/textures/blocks/stone.png', roots, 'texture')
    expect(appearance.icon).toBe('i-mdi-file-image-outline')
    expect(appearance.color).toBe('#0073FF')
    expect(appearance.fileTypeId).toBe('texture')
  })

  it('uses the independent local-light definition rather than the point-light alias', () => {
    const appearance = resolveFileIcon(
      'RP/local_lighting/local_lighting.json',
      roots,
      'localLightSettings'
    )
    expect(appearance.icon).toBe('i-mdi-spotlight')
    expect(appearance.fileTypeId).toBe('localLightSettings')
  })

  it('falls back by extension outside pack scopes', () => {
    const appearance = resolveFileIcon('notes/todo.json', roots)
    expect(appearance.icon).toBe('i-mdi-code-json')
    expect(appearance.color).toBeUndefined()
    expect(resolveFileIcon('README.md', roots).icon).toBe('i-mdi-language-markdown')
    expect(resolveFileIcon('docs/guide.markdown', roots).icon).toBe('i-mdi-language-markdown')
  })

  it('detects pack type from path', () => {
    expect(packTypeForPath('RP/textures/a.png', roots)?.id).toBe('resourcePack')
    expect(packTypeForPath('RP', roots)?.id).toBe('resourcePack')
    expect(packTypeForPath('RPX/textures/a.png', roots)).toBeUndefined()
    // Unconfigured packs keep their default folder, and a root of the project matches nothing.
    expect(packTypeForPath('BP/a.json')?.id).toBe('behaviorPack')
    expect(packTypeForPath('BP/a.json', { behaviorPack: '/' })).toBeUndefined()
  })

  it('picks the longest pack root and ignores slashes around it', () => {
    const nested = { behaviorPack: '/packs/', resourcePack: 'packs/resource/' }
    expect(packTypeForPath('packs/entities/a.json', nested)?.id).toBe('behaviorPack')
    expect(packTypeForPath('packs/resource/a.png', nested)?.id).toBe('resourcePack')
  })

  it('reads the extension from the file name only', () => {
    expect(resolveFileIcon('notes/A.PNG').icon).toBe('i-mdi-file-image-outline')
    for (const path of ['notes/.json', '.json', 'v1.json/readme', 'readme'])
      expect(resolveFileIcon(path).icon).toBe('i-mdi-file-outline')
  })
})

it('uses definition scopes and configured packs when importing root files', () => {
  const roots = { behaviorPack: 'packs/behavior', resourcePack: 'assets' }
  expect(fileImportDirectory('entity', 'anything.json', roots)).toBe('packs/behavior/entities')
  expect(fileImportDirectory('particle', 'anything.jsonc', roots)).toBe('assets/particles')
  expect(fileImportDirectory('geometry', 'anything.json', roots)).toBe('assets/models')
  expect(fileImportDirectory(null, 'function.mcfunction', roots)).toBe('packs/behavior/functions')
  expect(fileImportDirectory(null, 'notes.json', roots)).toBe('')
  expect(fileImportDirectory('entity', 'anything.json', { resourcePack: 'RP' })).toBe('')
})
