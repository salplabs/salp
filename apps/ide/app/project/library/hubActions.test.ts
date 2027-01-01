import { describe, expect, it } from 'vitest'
import type { ProjectCatalogEntry } from '@salplabs/ide-runtime/protocol'
import { opfsEntry } from '../../../test/projectCatalog'
import {
  filterCatalogProjects,
  isLinkedProject,
  projectNeedsAttention,
  selectRecentProjects
} from './libraryCatalog'

function catalogEntry(
  id: string,
  lastOpenedAt: number,
  overrides: Partial<ProjectCatalogEntry> = {}
): ProjectCatalogEntry {
  return {
    ...opfsEntry(id),
    lastOpenedAt,
    createdAt: lastOpenedAt,
    valid: true,
    ...overrides
  }
}

describe('selectRecentProjects', () => {
  it('orders by most recently opened first', () => {
    const projects = [catalogEntry('a', 100), catalogEntry('b', 300), catalogEntry('c', 200)]
    expect(selectRecentProjects(projects).map(p => p.id)).toEqual(['b', 'c', 'a'])
  })

  it('caps the result at the given limit (default 4)', () => {
    const projects = Array.from({ length: 8 }, (_, i) => catalogEntry(`p${i}`, i))
    const recent = selectRecentProjects(projects)
    expect(recent).toHaveLength(4)
    expect(recent.map(p => p.id)).toEqual(['p7', 'p6', 'p5', 'p4'])
  })

  it('does not mutate the input array', () => {
    const projects = [catalogEntry('a', 1), catalogEntry('b', 2)]
    const original = [...projects]
    selectRecentProjects(projects)
    expect(projects).toEqual(original)
  })

  it('respects a custom limit', () => {
    const projects = [catalogEntry('a', 1), catalogEntry('b', 2), catalogEntry('c', 3)]
    expect(selectRecentProjects(projects, 2).map(p => p.id)).toEqual(['c', 'b'])
  })
})

describe('catalog filtering', () => {
  it('matches project names, locations, and origins', () => {
    const projects = [
      catalogEntry('demo-addon', 1, { locationKey: 'opfs:projects/demo-addon' }),
      catalogEntry('library-addon', 2, {
        origin: 'fsa-library',
        locationKey: 'library:shared/projects/library-addon'
      }),
      catalogEntry('native-addon', 3, {
        origin: 'native',
        locationKey: '/Users/alex/projects/native-addon'
      })
    ]
    expect(filterCatalogProjects(projects, '/Users/alex').map(p => p.id)).toEqual(['native-addon'])
    expect(filterCatalogProjects(projects, 'fsa-library')).toEqual([])
  })

  it('can isolate projects that need access recovery', () => {
    const projects = [
      catalogEntry('ready', 1),
      catalogEntry('missing', 2, { permission: 'missing', valid: false })
    ]
    expect(projects.filter(projectNeedsAttention).map(p => p.id)).toEqual(['missing'])
    expect(filterCatalogProjects(projects, '', true).map(p => p.id)).toEqual(['missing'])
  })

  it('can isolate favorite projects', () => {
    const projects = [catalogEntry('regular', 1), catalogEntry('favorite', 2, { favorite: true })]
    expect(filterCatalogProjects(projects, '', false, true).map(p => p.id)).toEqual(['favorite'])
  })
})

describe('favorite and linked project helpers', () => {
  it('recognizes browser and native linked projects', () => {
    expect(isLinkedProject(catalogEntry('browser', 1, { origin: 'fsa-library' }))).toBe(true)
    expect(
      isLinkedProject(catalogEntry('native', 1, { origin: 'native', libraryId: 'library' }))
    ).toBe(true)
    expect(isLinkedProject(catalogEntry('desktop', 1, { origin: 'native' }))).toBe(false)
  })
})
