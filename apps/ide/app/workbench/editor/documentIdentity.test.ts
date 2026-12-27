import { describe, expect, it } from 'vitest'
import {
  documentPathSuffix,
  normalizeAssetPath,
  normalizeDocumentPath,
  projectRelativeDocumentPath,
  sameDocumentPath
} from './documentIdentity'

describe('documentIdentity', () => {
  it('normalizes asset lookup keys with lowercase and leading slash trim', () => {
    expect(normalizeAssetPath('RP\\Textures\\Grass.png')).toBe('rp/textures/grass.png')
    expect(normalizeAssetPath('./textures/foo')).toBe('textures/foo')
    expect(normalizeAssetPath('/textures/foo')).toBe('textures/foo')
  })

  it('normalizes separators without folding case', () => {
    expect(normalizeDocumentPath('BP\\Entities\\Cow.json')).toBe('BP/Entities/Cow.json')
    expect(normalizeDocumentPath('./RP/texts/en_US.lang')).toBe('RP/texts/en_US.lang')
    expect(normalizeDocumentPath('BP/A.json')).not.toBe(normalizeDocumentPath('BP/a.json'))
  })

  it('treats case-distinct authored paths as different documents', () => {
    expect(sameDocumentPath('BP/A.json', 'BP/a.json')).toBe(false)
    expect(sameDocumentPath('BP\\A.json', './BP/A.json')).toBe(true)
  })

  it('uses one project-relative identity for created and host-listed worlds', () => {
    const project = '/private/tmp/salp-smoke'
    const created = 'worlds/void-world'
    const listed = '/private/tmp/salp-smoke/worlds/void-world'
    expect(projectRelativeDocumentPath(created, project)).toBe(created)
    expect(projectRelativeDocumentPath(listed, project)).toBe(created)
    expect(projectRelativeDocumentPath(`${project}/worlds/void-world/`, `${project}/`)).toBe(
      created
    )
    expect(
      projectRelativeDocumentPath('/private/tmp/salp-smoke-other/worlds/void-world', project)
    ).toBe('/private/tmp/salp-smoke-other/worlds/void-world')
  })

  it('computes descendant suffixes without case folding', () => {
    expect(documentPathSuffix('BP/entities/cow.json', 'BP/entities')).toBe('/cow.json')
    expect(documentPathSuffix('BP/Entities/cow.json', 'BP/entities')).toBe(null)
    expect(documentPathSuffix('BP/entities', 'BP/entities')).toBe('')
  })
})
